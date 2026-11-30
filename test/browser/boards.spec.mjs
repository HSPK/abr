import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, expandBoardProjects, savedBoardPreferences } from "./fixtures.mjs";
import { refreshWorkspace } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request, options = {}) {
  await control(request, "reset", options);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#boards-tab")).toBeVisible();
}
const panel = (page, id = PAYMENTS) => page.locator(`.board-panel[data-session-id="${id}"]`);
const historyRequest = request => /\/(?:events|bootstrap|sync)$/.test(new URL(request.url()).pathname);
async function options(page) {
  const popup = page.getByRole("dialog", { name: "Board options", exact: true });
  const trigger = page.getByRole("button", { name: "Board options", exact: true });
  if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
  return popup;
}
async function boardAction(page, name) {
  await (await options(page)).getByRole("button", { name, exact: true }).click();
  await page.getByRole("button", { name: "Close Board options", exact: true }).click();
}
async function cardAction(page, card, name) {
  await card.getByRole("button", { name: "Card actions", exact: true }).click();
  await page.getByRole("dialog", { name: "Card actions", exact: true }).getByRole("button", { name, exact: true }).click();
}
async function choose(page, id, label) {
  await options(page);
  await page.locator(`#${id}`).click();
  await page.getByRole("option", { name: label, exact: true }).click();
  await page.getByRole("button", { name: "Close Board options", exact: true }).click();
}

test("departing board options preserve newly focused controls and immediate reopening", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#boards-tab").click();
  await options(page);
  await page.evaluate(() => {
    document.querySelector('button[aria-label="Close Board options"]').click();
    document.querySelector(".board-search input").focus();
  });
  const search = page.getByRole("searchbox", { name: "Search board", exact: true });
  await expect(page.locator(".board-options")).toHaveCount(0);
  await expect(search).toBeFocused();
  await options(page);
  await page.evaluate(() => {
    document.querySelector('button[aria-label="Close Board options"]').click();
    document.querySelector('button[aria-label="Board options"]').click();
  });
  await page.locator("#board-layout").focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("listbox", { name: "Board layout", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "Grid", exact: true })).toBeFocused();
});

for (const width of [1440, 390, 320]) test(`boards group sessions, keep stable responsive panels and preserve drafts at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request, { manySessions: 6 });
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft");
  await page.locator("#sessions-tab").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#boards-tab")).toBeFocused();
  await expect(page.locator("#boards-tab")).toHaveAttribute("aria-selected", "true");
  await expandBoardProjects(page);
  const section = page.locator(".board-section").filter({ has: panel(page) });
  await panel(page).scrollIntoViewIfNeeded();
  await expect(panel(page).getByRole("log")).toContainText("Retry strategy");
  await expect(section.locator(".board-panel")).toHaveCount(7);
  const columns = await section.locator(".board-panel").evaluateAll(items =>
    items.filter(item => item.getBoundingClientRect().top === items[0].getBoundingClientRect().top).length);
  if (width < 600) expect(columns).toBe(1);
  else expect(columns).toBeGreaterThan(1);
  const rows = await section.locator(".board-panel").evaluateAll(items => items.map(item => item.getBoundingClientRect().top));
  expect(rows.at(-1)).toBeGreaterThan(rows[0]);
  const before = await panel(page).boundingBox();
  await panel(page).evaluate(element => { element.dataset.stable = "original"; });
  await panel(page).getByRole("button", { name: "Star session", exact: true }).click();
  await expect(panel(page).getByRole("button", { name: "Unstar session", exact: true })).toBeVisible();
  await expect(panel(page)).toHaveAttribute("data-stable", "original");
  expect(await panel(page).boundingBox()).toEqual(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const settings = await page.locator("#workspace-menu-toggle").boundingBox();
  expect(settings.x + settings.width).toBeLessThanOrEqual(width);
  await page.screenshot({ path: info.outputPath("boards.png"), animations: "disabled" });
  await page.reload();
  await expect(page.locator("#boards-tab")).toHaveAttribute("aria-selected", "true");
  await cardAction(page, panel(page), "Open session");
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("boards lazily read only visible panels, cap concurrency and stop hidden reads", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await login(page, request, { manySessions: 60 });
  const reads = [];
  let active = 0, maximum = 0;
  await page.route("**/api/sessions/*/*?*", async route => {
    if (!historyRequest(route.request())) return route.continue();
    reads.push(route.request().url());
    active++;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 80));
    await route.continue();
    active--;
  });
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  await expect.poll(() => active).toBe(0);
  expect(new Set(reads.map(url => new URL(url).pathname)).size).toBeLessThan(20);
  expect(maximum).toBeLessThanOrEqual(3);
  expect(reads.every(url => {
    const parsed = new URL(url), query = parsed.searchParams;
    return Number(query.get("limit")) <= 200 &&
      (!parsed.pathname.endsWith("/events") || query.get("compact") === "true");
  })).toBe(true);
  await boardAction(page, "Collapse all cards");
  const collapsedReads = reads.length;
  await refreshWorkspace(page);
  await page.waitForTimeout(150);
  expect(reads.length).toBe(collapsedReads);
  await boardAction(page, "Restore all cards");
  await expect.poll(() => reads.length).toBeGreaterThan(collapsedReads);
  await page.locator("#machines-tab").click();
  const count = reads.length;
  await page.waitForTimeout(150);
  expect(reads.length).toBe(count);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("native histories recover on retry and reconnect; generation changes discard the old source", async ({ page, request }) => {
  await login(page, request);
  await control(request, "native-history", { id: DOCS, unavailable: true });
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  const docs = panel(page, DOCS);
  await docs.scrollIntoViewIfNeeded();
  await expect(docs).toContainText("History unavailable");
  await control(request, "native-history", { id: DOCS, unavailable: false });
  await cardAction(page, docs, "Refresh history");
  await expect(docs.getByRole("log")).toContainText("Documentation build is complete");
  await control(request, "events", { id: DOCS, prefix: "Updated board reply" });
  await refreshWorkspace(page);
  await expect(docs.getByRole("log")).toContainText("Updated board reply");
  await control(request, "machine", { id: MACHINE, connected: false });
  await expect(docs.locator(".board-panel-meta")).toContainText("Offline");
  await control(request, "events", { id: DOCS, prefix: "Reply written while disconnected" });
  await control(request, "machine", { id: MACHINE, connected: true });
  await expect(docs.getByRole("log")).toContainText("Reply written while disconnected");
  await control(request, "native-history", { id: DOCS, replace: true });
  await control(request, "session", { id: DOCS, patch: { generation: "generation-2" } });
  await expect(docs.getByRole("log")).toContainText("Reply from rewritten native history");
  await expect(docs.getByRole("log")).not.toContainText("Documentation build is complete");
  await page.locator("#machines-tab").click();
  await page.locator("#boards-tab").click();
  await expect(docs.getByRole("log")).toContainText("Reply from rewritten native history");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("board timelines render safe Markdown and preserve existing messages on refresh", async ({ page, request }) => {
  await login(page, request);
  const remoteImages = [];
  await page.route("https://board-image.invalid/**", async route => { remoteImages.push(route.request().url()); await route.abort(); });
  await control(request, "events", { id: DOCS, prefix: [
    "## A readable reply", "**Important** details", "```ts\nconst answer = 42;\n```",
    "[Runbook](https://example.com/runbook)", "[Unsafe](javascript:alert(1))", "[Local file](file:///tmp/report.html)",
    '<img src="https://board-image.invalid/pixel.png" onerror="window.boardUnsafe = true">',
    "<script>window.boardUnsafe = true</script>",
  ].join("\n\n") });
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  const preview = panel(page, DOCS).getByRole("log");
  await expect(preview.getByRole("heading", { name: "A readable reply" })).toBeVisible();
  await expect(preview.locator("strong")).toHaveText("Important");
  await expect(preview.locator("pre code")).toContainText("const answer = 42;");
  await preview.locator("pre").evaluate(element => { element.dataset.stable = "original"; });
  await expect(preview.getByRole("link", { name: "Runbook" })).toHaveAttribute("rel", "noopener noreferrer");
  await expect(preview.locator('img[src^="https://board-image.invalid"], script, [onerror]')).toHaveCount(0);
  await expect(preview.getByRole("link", { name: "Unsafe", exact: true })).toHaveCount(0);
  await expect(preview.getByRole("link", { name: "Local file", exact: true })).toHaveAttribute("href", /\/local-report\?/);
  expect(remoteImages).toEqual([]);
  expect(await page.evaluate(() => window.boardUnsafe)).toBeUndefined();
  const refreshed = page.waitForResponse(response => response.url().includes(encodeURIComponent(DOCS)) && historyRequest(response.request()));
  await cardAction(page, panel(page, DOCS), "Refresh history");
  await refreshed;
  await expect(preview).toHaveAttribute("aria-busy", "false");
  await expect(preview.locator("pre")).toHaveAttribute("data-stable", "original");
  await control(request, "events", { id: DOCS, prefix: "## Changed reply\n\nUpdated **body**." });
  await cardAction(page, panel(page, DOCS), "Refresh history");
  await expect(preview.getByRole("heading", { name: "Changed reply" })).toBeVisible();
  await expect(preview).toContainText("A readable reply");
  await expect(preview.locator("strong")).toHaveText(["Important", "body"]);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("status columns track running, unread, input and offline without dispatching commands", async ({ page, request }) => {
  await login(page, request);
  await control(request, "session", { id: DOCS, patch: { cwd: "/workspace/services/payments-api" } });
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  await choose(page, "board-layout", "Status columns");
  const section = page.locator(".board-section").filter({ has: panel(page) });
  await expect(section.locator(".board-lane")).toHaveCount(2);
  await boardAction(page, "Show empty groups");
  await expect(section.locator(".board-lane")).toHaveCount(6);
  const inLane = state => section.locator(`.board-lane[data-state="${state}"] .board-panel[data-session-id="${PAYMENTS}"]`);
  await expect(inLane("running")).toHaveCount(1);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle", lastResponse: { id: "board-unread", completed: true } } });
  await expect(inLane("unread")).toHaveCount(1);
  await expect(inLane("running")).toHaveCount(0);
  await inLane("unread").getByRole("button", { name: "Star session", exact: true }).click();
  await expect(inLane("unread")).toHaveCount(0);
  await expect(inLane("idle").getByRole("button", { name: "Unstar session", exact: true })).toBeVisible();
  await control(request, "session", { id: PAYMENTS, patch: { activity: "waiting_permission", pendingInteractions: 1 } });
  await expect(inLane("attention")).toHaveCount(1);
  await control(request, "session", { id: PAYMENTS, patch: { connected: false } });
  await expect(inLane("offline")).toHaveCount(1);
  await control(request, "session", { id: PAYMENTS, patch: { connected: true, activity: "running", pendingInteractions: 0 } });
  await expect(inLane("running")).toHaveCount(1);
  await section.getByRole("button", { name: "Toggle Running group", exact: true }).click();
  await expect(panel(page)).toBeHidden();
  await boardAction(page, "Restore all cards");
  await expect(panel(page)).toBeVisible();
  await choose(page, "board-grouping", "By machine");
  await expect(page.locator(".board-section")).toHaveCount(2);
  await choose(page, "board-grouping", "No grouping");
  await expect(page.locator(".board-section")).toHaveCount(1);
  await page.getByRole("button", { name: "Toggle group All sessions", exact: true }).click();
  await expect(panel(page)).toBeHidden();
  await expect.poll(async () => (await savedBoardPreferences(page))?.collapsedGroups?.includes("all")).toBe(true);
  await page.reload();
  await expect(page.getByRole("button", { name: "Toggle group All sessions", exact: true })).toHaveAttribute("aria-expanded", "false");
  await boardAction(page, "Restore all cards");
  await expect(panel(page)).toBeVisible();
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("board name, star and updated sorting combines with filters and survives refresh", async ({ page, request }) => {
  await login(page, request);
  await control(request, "session", { id: DOCS, patch: { title: "Sort Alpha", cwd: "/workspace/services/payments-api" } });
  await control(request, "session", { id: PAYMENTS, patch: { title: "Sort Zulu" } });
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  await page.getByRole("searchbox", { name: "Search board", exact: true }).fill("Sort");
  const ids = () => page.locator(".board-panel").evaluateAll(items => items.map(item => item.dataset.sessionId));
  await choose(page, "board-sort", "Name");
  await expect.poll(ids).toEqual([DOCS, PAYMENTS]);
  await boardAction(page, "Reverse sort direction");
  await expect.poll(ids).toEqual([PAYMENTS, DOCS]);
  await panel(page).getByRole("button", { name: "Star session", exact: true }).click();
  await choose(page, "board-sort", "Starred first");
  await expect.poll(ids).toEqual([PAYMENTS, DOCS]);
  await control(request, "session", { id: DOCS, patch: { title: "Sort Alpha updated" } });
  await choose(page, "board-sort", "Updated");
  await expect.poll(ids).toEqual([DOCS, PAYMENTS]);
  await boardAction(page, "Starred only");
  await expect.poll(ids).toEqual([PAYMENTS]);
  await choose(page, "board-layout", "List");
  await expect.poll(async () => (await savedBoardPreferences(page))?.layout).toBe("list");
  await page.reload();
  await options(page);
  await expect(page.locator("#board-layout")).toHaveAttribute("data-value", "list");
  await expect(page.locator("#board-sort")).toHaveAttribute("data-value", "updated");
  await page.getByRole("button", { name: "Close Board options", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search board", exact: true })).toHaveValue("Sort");
  await expect.poll(ids).toEqual([PAYMENTS]);
  await boardAction(page, "Clear filters");
  await expect(page.locator(".board-panel")).toHaveCount(3);
  await page.getByRole("searchbox", { name: "Search board", exact: true }).fill("nothing matches this");
  await expect(page.locator(".boards-page")).toContainText("No sessions match these filters");
  await boardAction(page, "Reset board view");
  await options(page);
  await expect(page.locator("#board-layout")).toHaveAttribute("data-value", "grid");
  await page.getByRole("button", { name: "Close Board options", exact: true }).click();
  await expect(page.locator(".board-panel")).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("manual drag and keyboard moves persist within groups without changing native states", async ({ page, request }) => {
  await login(page, request, { manySessions: 3 });
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  const group = page.locator(".board-section").filter({ has: panel(page) });
  const order = () => group.locator(".board-panel").evaluateAll(items => items.map(item => item.dataset.sessionId));
  const original = await order();
  const source = panel(page, original[1]);
  await source.getByRole("button", { name: "Reorder card", exact: true }).dragTo(panel(page, original[0]), { targetPosition: { x: 10, y: 10 } });
  await expect.poll(order).toEqual([original[1], original[0], ...original.slice(2)]);
  await source.getByRole("button", { name: "Reorder card", exact: true }).focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(order).toEqual(original);
  await cardAction(page, source, "Move later");
  const changed = [original[0], original[2], original[1], ...original.slice(3)];
  await expect.poll(order).toEqual(changed);
  await expect.poll(async () => (await savedBoardPreferences(page))?.order?.length ?? 0).toBeGreaterThan(0);
  await page.reload();
  await expect.poll(order).toEqual(changed);
  const before = await order();
  await panel(page, DOCS).getByRole("button", { name: "Reorder card", exact: true }).dragTo(panel(page), { targetPosition: { x: 10, y: 10 } });
  await expect.poll(order).toEqual(before);
  await expect(panel(page)).toHaveAttribute("data-state", "running");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390, 320]) test(`cards resize, scroll independently and restore without session launches at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request, { manySessions: 3 });
  const mutations = [];
  page.on("request", item => {
    if (item.method() === "POST" && (/\/api\/commands$/.test(item.url()) || /\/workspace$/.test(item.url()))) mutations.push(item.url());
  });
  await control(request, "events", { id: PAYMENTS, prefix: Array.from({ length: 120 }, (_, i) => `Reply line ${i}: readable board content`).join("\n") });
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  const card = panel(page), preview = card.getByRole("log");
  await card.scrollIntoViewIfNeeded();
  await expect(preview).toContainText("Reply line 0");
  const resize = card.getByRole("separator", { name: "Resize conversation height", exact: true });
  const startingHeight = Number(await resize.getAttribute("aria-valuenow"));
  await resize.focus();
  await page.keyboard.press("ArrowDown");
  await expect(resize).toHaveAttribute("aria-valuenow", String(startingHeight + 10));
  await resize.scrollIntoViewIfNeeded();
  const bounds = await resize.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2 + 40);
  await page.mouse.up();
  await expect(resize).toHaveAttribute("aria-valuenow", String(startingHeight + 50));
  await preview.scrollIntoViewIfNeeded();
  const boardScroll = await page.locator("#boards-page").evaluate(element => element.scrollTop);
  await preview.hover();
  await page.mouse.wheel(0, -150);
  await expect.poll(() => preview.evaluate(element => element.scrollTop)).toBeLessThan(0);
  expect(await page.locator("#boards-page").evaluate(element => element.scrollTop)).toBe(boardScroll);
  await cardAction(page, card, "Expand card");
  await expect(card).toHaveAttribute("data-expanded", "true");
  await card.getByRole("button", { name: "Collapse card", exact: true }).click();
  await expect(preview).toBeHidden();
  await expect.poll(async () => (await savedBoardPreferences(page))?.cards?.find(([key]) => key === PAYMENTS)?.[1]?.collapsed).toBe(true);
  await page.reload();
  await expect(card).toHaveAttribute("data-collapsed", "true");
  await card.getByRole("button", { name: "Restore card", exact: true }).click();
  await expect(preview).toBeVisible();
  await expect(resize).toHaveAttribute("aria-valuenow", String(startingHeight + 50));
  await cardAction(page, card, "Shrink card");
  await resize.focus();
  await page.keyboard.press("Enter");
  await options(page);
  await page.getByRole("slider", { name: "Default conversation height", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(resize).toHaveAttribute("aria-valuenow", String(startingHeight + 20));
  await page.getByRole("slider", { name: "Card width", exact: true }).focus();
  await page.keyboard.press("End");
  await expect(page.getByRole("slider", { name: "Card width", exact: true })).toHaveValue("600");
  await page.getByRole("button", { name: "Close Board options", exact: true }).click();
  await choose(page, "board-layout", "Status columns");
  await page.locator("#boards-page").evaluate(element => { element.scrollTop = 0; });
  await page.screenshot({ path: info.outputPath("board-overview.png"), animations: "disabled" });
  await card.scrollIntoViewIfNeeded();
  await expect(preview).toContainText("Reply line 0");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("board-columns.png"), animations: "disabled" });
  await boardAction(page, "Collapse all cards");
  await expect(card).toHaveAttribute("data-collapsed", "true");
  await boardAction(page, "Restore all cards");
  await expect(card).toHaveAttribute("data-collapsed", "false");
  expect(mutations).toEqual([]);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390, 320]) test(`board canvas has independent panels and compact controls at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request, { manySessions: 3 });
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  const canvas = page.locator("#boards-page");
  const chrome = await canvas.evaluate(element => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, border: style.borderWidth, shadow: style.boxShadow };
  });
  expect(chrome).toEqual({ background: "rgba(0, 0, 0, 0)", border: "0px", shadow: "none" });
  const heading = page.locator(".boards-heading");
  const headerHeight = await heading.evaluate(element => parseFloat(getComputedStyle(element).getPropertyValue("--panel-header-height")) || 54);
  expect((await heading.boundingBox()).height).toBe(headerHeight);
  await expect(page.getByRole("button", { name: "Collapse all cards", exact: true })).toHaveCount(0);
  const popup = await options(page);
  const popupBox = await popup.boundingBox();
  expect(popupBox.x).toBeGreaterThanOrEqual(0);
  expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(width);
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await expect(page.getByRole("button", { name: "Board options", exact: true })).toBeFocused();
  await panel(page, DOCS).scrollIntoViewIfNeeded();
  await expect(panel(page, DOCS).getByRole("log")).toContainText("Documentation build is complete");
  await canvas.evaluate(element => { element.scrollTop = 0; });
  await page.screenshot({ path: info.outputPath("canvas-panels.png"), animations: "disabled" });
  await choose(page, "board-layout", "Status columns");
  const laneColors = await page.locator(".board-lane").evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor));
  expect(laneColors.every(color => color === "rgba(0, 0, 0, 0)")).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("card width follows pointer independently, cancels and persists; list and columns stay resizable", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, request, { manySessions: 3 });
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  const card = panel(page);
  await card.scrollIntoViewIfNeeded();
  const neighbor = page.locator(".board-section").filter({ has: card }).locator(".board-panel").nth(1);
  const neighborWidth = (await neighbor.boundingBox()).width;
  const resize = card.getByRole("separator", { name: "Resize card width", exact: true });
  const original = (await card.boundingBox()).width;
  const edge = await resize.boundingBox();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 80, edge.y + edge.height / 2, { steps: 4 });
  await expect.poll(async () => (await card.boundingBox()).width).toBe(original + 80);
  await page.mouse.up();
  expect((await neighbor.boundingBox()).width).toBe(neighborWidth);
  await resize.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await card.boundingBox()).width).toBe(original + 90);
  const moved = await resize.boundingBox();
  await page.mouse.move(moved.x + moved.width / 2, moved.y + moved.height / 2);
  await page.mouse.down();
  await page.mouse.move(moved.x + moved.width / 2 + 40, moved.y + moved.height / 2);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(async () => (await card.boundingBox()).width).toBe(original + 90);
  await expect.poll(async () => (await savedBoardPreferences(page))?.cards?.find(([key]) => key === PAYMENTS)?.[1]?.width).toBe(original + 90);
  await page.reload();
  await expect.poll(async () => (await card.boundingBox()).width).toBe(original + 90);
  await choose(page, "board-layout", "List");
  await cardAction(page, card, "Reset card size");
  const fullWidth = (await card.boundingBox()).width;
  const listEdge = await resize.boundingBox();
  await page.mouse.move(listEdge.x + listEdge.width / 2, listEdge.y + listEdge.height / 2);
  await page.mouse.down();
  await page.mouse.move(listEdge.x + listEdge.width / 2 - 60, listEdge.y + listEdge.height / 2);
  await page.mouse.up();
  await expect.poll(async () => (await card.boundingBox()).width).toBe(Math.min(900, fullWidth - 60));
  await choose(page, "board-layout", "Status columns");
  await cardAction(page, card, "Reset card size");
  await resize.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await card.boundingBox()).width).toBe(original + 10);
  await cardAction(page, card, "Expand card");
  await expect(resize).toBeHidden();
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
