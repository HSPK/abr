import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request) {
  await control(request, "reset");
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft");
}
async function open(page) {
  await expect(page.locator("#composer-details")).toHaveCount(0);
  await page.locator("#model-settings").click();
  await page.locator("#usage-toggle").click();
  await page.getByRole("button", { name: "View context composition", exact: true }).click();
  await expect(page.getByRole("region", { name: "Context composition", exact: true })).toBeVisible();
}

test.describe("wide touch search", () => {
  test.use({ viewport: { width: 1194, height: 834 }, isMobile: true, hasTouch: true });
  test("model and context searches keep their input size on focus", async ({ page, request }) => {
    await login(page, request);
    await page.locator("#model-settings").tap();
    async function checkSearch(name) {
      const search = page.getByRole("searchbox", { name });
      await expect(search).toHaveCSS("font-size", "16px");
      await search.tap();
      await expect(search).toBeFocused();
      await expect(search).toHaveCSS("font-size", "16px");
    }
    await checkSearch("Search models");
    await page.locator("#usage-toggle").tap();
    await page.getByRole("button", { name: "View context composition" }).tap();
    await checkSearch("Search context sources");
  });
});

for (const width of [1440, 390, 320]) test(`Usage replaces its contents with context composition in place at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#model-settings").click();
  await page.locator("#usage-toggle").click();
  await expect(page.getByRole("region", { name: "Quota usage", exact: true })).toContainText("25 / 100");
  expect((await control(request, "commands")).inspectionReads.filter(read => read.kind === "context")).toHaveLength(0);
  const surface = await page.locator(".composer-popover").elementHandle();
  const arrow = page.getByRole("button", { name: "View context composition", exact: true });
  await expect(arrow).toHaveText("");
  await expect(arrow.locator(".icon-forward")).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("context-usage-entry.png"), animations: "disabled" });
  await arrow.click();
  const details = page.getByRole("region", { name: "Context composition", exact: true });
  await expect(details).toContainText("20,000 / 100,000 tokens");
  await expect(details.getByRole("table", { name: "Context categories", exact: true }).getByRole("row")).toHaveCount(6);
  await expect(details.getByRole("table", { name: "Context source tokens", exact: true })).toContainText("Included in System tools");
  await expect(details.getByRole("meter")).toHaveAttribute("aria-valuenow", "20000");
  await expect(page.locator(".composer-popover")).toHaveCount(1);
  expect(await surface.evaluate(element => element.isConnected)).toBe(true);
  expect((await page.locator(".composer-popover").boundingBox()).width).toBeLessThanOrEqual(280);
  await expect(page.locator(".modal, .dialog-backdrop, .usage-details")).toHaveCount(0);
  await expect(details.getByRole("button", { name: "Back to usage" })).toBeFocused();
  await page.screenshot({ path: info.outputPath("context-composition.png"), animations: "disabled" });
  await details.getByRole("searchbox", { name: "Search context sources" }).fill("bash");
  await expect(details.getByRole("table", { name: "Context source tokens", exact: true }).getByRole("row")).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("context-sources.png"), animations: "disabled" });
  await details.getByRole("button", { name: "Refresh context composition" }).click();
  await expect.poll(async () => (await control(request, "commands")).inspectionReads.filter(read => read.kind === "context").length).toBeGreaterThanOrEqual(2);
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await details.getByRole("button", { name: "Back to usage" }).click();
  await expect(page.getByRole("region", { name: "Quota usage", exact: true })).toBeVisible();
  await expect(arrow).toBeFocused();
  expect(await surface.evaluate(element => element.isConnected)).toBe(true);
  await arrow.press("Enter");
  await expect(details.getByRole("searchbox", { name: "Search context sources" })).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(page.locator(".composer-popover")).toHaveCount(0);
  await page.locator("#model-settings").click();
  await page.locator("#usage-toggle").click();
  await expect(arrow).toBeVisible();
  await expect(details).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("unreported and unsupported context never become zero-filled success", async ({ page, request }) => {
  await login(page, request);
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "context", total: 0, truncated: false, summary: null, rows: [] } });
  await open(page);
  const details = page.getByRole("region", { name: "Context composition", exact: true });
  await expect(details).toContainText("has not been reported");
  await expect(details.getByRole("meter")).toHaveCount(0);
  await page.keyboard.press("Escape");
  const session = (await control(request, "commands")).sessions.find(item => item.id === PAYMENTS);
  await control(request, "session", { id: PAYMENTS, patch: { capabilities: {
    ...session.capabilities, inspection: ["quota"], input: { ...session.capabilities.input,
      slashCommands: [...session.capabilities.input.slashCommands, { name: "context", description: "Legacy", usage: "/context" }] },
  } } });
  await page.locator("#message").fill("/context");
  await page.locator("#message").press("Enter");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await open(page);
  await expect(details).toContainText("Update erga and reload its extension");
  await expect(details.getByRole("button", { name: "Refresh context composition" })).toBeDisabled();
  await expect(details.getByRole("meter")).toHaveCount(0);
});

test("a generation change closes context details and discards a late snapshot", async ({ page, request }) => {
  await login(page, request);
  let release, blocked = false;
  await page.route("**/inspect?**", async route => {
    if (new URL(route.request().url()).searchParams.get("kind") !== "context" || blocked) return route.continue();
    const response = await route.fetch(), data = await response.json();
    data.snapshot.rows[0].label = "Old generation source";
    blocked = true;
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ json: data });
  });
  await open(page);
  await expect.poll(() => blocked).toBe(true);
  await control(request, "session", { id: PAYMENTS, patch: { generation: "next-generation" } });
  await expect(page.getByRole("region", { name: "Context composition", exact: true })).toHaveCount(0);
  release();
  await open(page);
  const details = page.getByRole("region", { name: "Context composition", exact: true });
  await expect(details).toContainText("Code review");
  await expect(details).not.toContainText("Old generation source");
});
