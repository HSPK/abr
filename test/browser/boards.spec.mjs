import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";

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
const previewRequest = request => new URL(request.url()).searchParams.get("view") === "conversation";

for (const width of [1440, 390, 320]) test(`boards group sessions, keep stable responsive panels and preserve drafts at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request, { manySessions: 6 });
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft");
  await page.locator("#sessions-tab").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#boards-tab")).toBeFocused();
  await expect(page.locator("#boards-tab")).toHaveAttribute("aria-selected", "true");
  const section = page.locator(".board-section").filter({ has: panel(page) });
  await panel(page).scrollIntoViewIfNeeded();
  await expect(panel(page).locator(".board-preview")).toContainText("Retry strategy");
  await expect(section.locator(".board-panel")).toHaveCount(7);
  const columns = await section.locator(".board-grid").evaluate(element => getComputedStyle(element).gridTemplateColumns.split(" ").length);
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
  await panel(page).getByRole("button", { name: "Open session", exact: true }).click();
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("boards lazily read only visible panels, cap concurrency and stop hidden reads", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await login(page, request, { manySessions: 60 });
  const reads = [];
  let active = 0, maximum = 0;
  await page.route("**/api/sessions/*/events?*", async route => {
    if (!previewRequest(route.request())) return route.continue();
    reads.push(route.request().url());
    active++;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 80));
    await route.continue();
    active--;
  });
  await page.locator("#boards-tab").click();
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  await expect.poll(() => page.locator(".board-panel footer").filter({ hasText: "Updating" }).count()).toBe(0);
  expect(reads.length).toBeLessThan(20);
  expect(maximum).toBeLessThanOrEqual(3);
  expect(reads.every(url => {
    const query = new URL(url).searchParams;
    return query.get("compact") === "true" && query.get("limit") === "8";
  })).toBe(true);
  await page.locator("#machines-tab").click();
  const count = reads.length;
  await page.waitForTimeout(150);
  expect(reads.length).toBe(count);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("failed native previews recover on retry and reconnect; generation changes discard the old reply", async ({ page, request }) => {
  await login(page, request);
  await control(request, "native-history", { id: DOCS, unavailable: true });
  await page.locator("#boards-tab").click();
  const docs = panel(page, DOCS);
  await docs.scrollIntoViewIfNeeded();
  await expect(docs.locator(".board-preview")).toContainText("History preview unavailable");
  await control(request, "native-history", { id: DOCS, unavailable: false });
  await docs.getByRole("button", { name: "Refresh preview" }).click();
  await expect(docs.locator(".board-preview")).toContainText("Documentation build is complete");
  await control(request, "events", { id: DOCS, prefix: "Updated board reply" });
  await page.locator("#refresh").click();
  await expect(docs.locator(".board-preview")).toContainText("Updated board reply");
  await control(request, "machine", { id: MACHINE, connected: false });
  await expect(docs.locator(".board-panel-meta")).toContainText("Offline");
  await control(request, "events", { id: DOCS, prefix: "Reply written while disconnected" });
  await control(request, "machine", { id: MACHINE, connected: true });
  await expect(docs.locator(".board-preview")).toContainText("Reply written while disconnected");
  await control(request, "native-history", { id: DOCS, replace: true });
  await control(request, "session", { id: DOCS, patch: { generation: "generation-2" } });
  await expect(docs.locator(".board-preview")).toContainText("Reply from rewritten native history");
  await expect(docs.locator(".board-preview")).not.toContainText("Documentation build is complete");
  await page.locator("#machines-tab").click();
  await page.locator("#boards-tab").click();
  await expect(docs.locator(".board-preview")).toContainText("Reply from rewritten native history");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
