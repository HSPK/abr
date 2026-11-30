import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, expandBoardProjects, savedBoardPreferences } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator("#boards-tab").click();
}
const tabs = page => page.getByRole("tablist", { name: "Board tabs", exact: true });
const tab = (page, name) => tabs(page).getByRole("tab", { name, exact: true });
const card = (page, id = PAYMENTS) => page.locator(`.board-panel[data-session-id="${id}"]`);
async function add(page, type, name = type) {
  await page.getByRole("button", { name: "New board tab", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New board tab", exact: true });
  await dialog.locator("#board-tab-type").click();
  await page.getByRole("option", { name: type, exact: true }).click();
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Create tab", exact: true }).click();
  await expect(tab(page, name)).toHaveAttribute("aria-selected", "true");
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390, 320]) test(`board tab dialog shares New session spacing and fields at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.locator("#sessions-tab").click();
  await page.getByRole("button", { name: "New session", exact: true }).click();
  const session = page.getByRole("dialog", { name: "New session", exact: true });
  await expect(session).toHaveCSS("opacity", "1");
  const readStyle = element => {
    const form = element.querySelector("form"), input = form.querySelector("input");
    const select = form.querySelector(".select-control-trigger"), label = form.querySelector("label");
    const fields = ["minHeight", "fontSize", "borderRadius", "padding", "borderColor", "backgroundColor"];
    return {
      width: element.getBoundingClientRect().width,
      padding: getComputedStyle(form).padding,
      gap: getComputedStyle(form).gap,
      input: Object.fromEntries(fields.map(key => [key, getComputedStyle(input)[key]])),
      select: Object.fromEntries(fields.map(key => [key, getComputedStyle(select)[key]])),
      labelWeight: getComputedStyle(label).fontWeight,
    };
  };
  const reference = await session.evaluate(readStyle);
  await page.locator("#new-session-close").click();
  await expect(session).toHaveCount(0);
  await page.locator("#boards-tab").click();
  await page.getByRole("button", { name: "New board tab", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New board tab", exact: true });
  await expect(dialog).toHaveCSS("opacity", "1");
  expect(await dialog.evaluate(readStyle)).toEqual(reference);
  const insets = await dialog.evaluate(element => {
    const bounds = element.getBoundingClientRect(), input = element.querySelector("input").getBoundingClientRect();
    const submit = element.querySelector('button[type="submit"]').getBoundingClientRect();
    return { left: input.left - bounds.left, right: bounds.right - input.right, bottom: bounds.bottom - submit.bottom };
  });
  for (const inset of Object.values(insets)) expect(inset).toBeGreaterThanOrEqual(12);
  await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
  await page.screenshot({ path: info.outputPath("new-board-tab-dialog.png"), animations: "disabled", fullPage: true });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(tabs(page).getByRole("tab")).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 320]) test(`tabs keep compact left-aligned controls and independent views at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await expect(page.locator(".boards-title,.board-count")).toHaveCount(0);
  await expect(tab(page, "Projects")).toHaveAttribute("aria-selected", "true");
  await expect(card(page)).toHaveCount(0);
  const search = page.getByRole("searchbox", { name: "Search board", exact: true });
  const header = await page.locator(".boards-heading").boundingBox(), box = await search.boundingBox(), tabBox = await tabs(page).boundingBox();
  expect(box.x - header.x).toBeCloseTo(13, 0);
  expect(tabBox.x).toBeGreaterThanOrEqual(box.x + box.width);
  const headerHeight = await page.locator(".boards-heading").evaluate(element => parseFloat(getComputedStyle(element).getPropertyValue("--panel-header-height")) || 54);
  expect(header.height).toBe(headerHeight);
  await expandBoardProjects(page);
  await search.fill("docs");
  await expect(card(page, DOCS)).toBeVisible();
  await card(page, DOCS).getByRole("button", { name: "Star session", exact: true }).click();
  await add(page, "Machines");
  await expect(search).toHaveValue("");
  await expect(page.locator(".board-section")).toHaveCount(2);
  await add(page, "Status");
  await expect(page.locator(".board-lanes")).toHaveAttribute("data-layout", "columns");
  await add(page, "Starred");
  await expect(card(page, DOCS)).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await add(page, "Custom", "Focus");
  await search.fill("payments");
  await expect(card(page)).toBeVisible();
  await expect.poll(async () => (await savedBoardPreferences(page))?.query).toBe("payments");
  await page.reload();
  await expect(tab(page, "Focus")).toHaveAttribute("aria-selected", "true");
  await expect(search).toHaveValue("payments");
  await tab(page, "Projects").click();
  await expect(search).toHaveValue("docs");
  await expect(card(page, DOCS)).toBeVisible();
  await tab(page, "Projects").focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "Machines")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("End");
  await expect(tab(page, "Focus")).toHaveAttribute("aria-selected", "true");
  await expect(card(page).getByRole("log")).toContainText("Retry strategy");
  await page.screenshot({ path: info.outputPath("board-tabs.png"), animations: "disabled" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("rename and remove affect only saved tabs and hidden views stop reading", async ({ page, request }) => {
  await login(page);
  await expandBoardProjects(page);
  await expect(card(page).getByRole("log")).toContainText("Retry strategy");
  await add(page, "Starred", "Empty view");
  await expect(page.locator(".board-panel")).toHaveCount(0);
  const reads = [];
  page.on("request", item => { if (/\/(?:bootstrap|sync|events|interactions)\?/.test(item.url())) reads.push(item.url()); });
  await control(request, "events", { id: PAYMENTS, prefix: "Inactive tab catches up later" });
  await page.waitForTimeout(200);
  expect(reads).toEqual([]);
  await page.getByRole("button", { name: "Tab actions", exact: true }).click();
  await page.getByRole("button", { name: "Rename tab", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Rename board tab", exact: true });
  await dialog.getByLabel("Name", { exact: true }).fill(" ");
  await dialog.getByRole("button", { name: "Save tab", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Enter a tab name");
  await dialog.getByLabel("Name", { exact: true }).fill("Favorites");
  await dialog.getByRole("button", { name: "Save tab", exact: true }).click();
  await expect(tab(page, "Favorites")).toBeVisible();
  await page.getByRole("button", { name: "Tab actions", exact: true }).click();
  await page.getByRole("button", { name: "Remove tab", exact: true }).click();
  const remove = page.getByRole("dialog", { name: "Remove board tab", exact: true });
  await expect(remove.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await expect(tab(page, "Favorites")).toBeVisible();
  await remove.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(tab(page, "Favorites")).toBeVisible();
  await page.getByRole("button", { name: "Tab actions", exact: true }).click();
  await page.getByRole("button", { name: "Remove tab", exact: true }).click();
  await remove.getByRole("button", { name: "Remove tab", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove tab", exact: true })).toHaveCount(0);
  await expect(tab(page, "Projects")).toHaveAttribute("aria-selected", "true");
  await expect(card(page).getByRole("log")).toContainText("Inactive tab catches up later");
  await page.getByRole("button", { name: "Tab actions", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove tab", exact: true })).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
