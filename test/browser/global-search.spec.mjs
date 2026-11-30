import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, MACHINE } from "./fixtures.mjs";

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
  await control(request, "session", { id: PAYMENTS, patch: { title: "ABR interface polish" } });
  const titles = ["Review native message delivery", "Training results and evaluation", "Refine the file browser",
    "Investigate delayed command receipts across reconnecting sessions"];
  for (const [index, title] of titles.entries()) await control(request, "session", {
    id: `${MACHINE}:extension:extra-${index}`, patch: { title, activity: index % 2 ? "idle" : "waiting" },
  });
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
    await login(page);
    await page.evaluate(() => document.fonts.ready);
    const dialog = page.locator("#global-search-dialog"), input = page.locator("#global-search-input");
    const results = page.locator(".global-search-result");
    await expect(results.first()).toContainText("ABR interface polish");
    await expect(results.first().getByRole("img", { name: "Working" })).toHaveAttribute("data-state", "working");
    await expect(input).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(input).toHaveCSS("border-top-width", "0px");
    await expect(results.first().locator(".global-search-result-title")).toHaveCSS("font-weight", "400");
    await expect(dialog).toHaveCSS("border-radius", "8px");
    await expect(page.locator(".global-search-scopes .button").first()).toHaveCSS("text-decoration-line", "none");
    if (hasTouch) {
      await expect(input).toHaveCSS("font-size", "16px");
      await expect(page.locator(".global-search-footer")).toBeHidden();
    }
    await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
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
    await expect(title).toHaveCSS("font-weight", "400");
    expect(await title.boundingBox()).toEqual(before);
    await input.fill("no-matching-session");
    await expect(page.locator(".global-search-empty")).toContainText("No results");
    expect(await dialog.boundingBox()).toEqual(box);

    await page.getByRole("tab", { name: "Messages", exact: true }).click();
    await input.fill("");
    await expect(page.locator(".global-search-empty")).toContainText("Find a message");
    expect(await dialog.boundingBox()).toEqual(box);
    await page.screenshot({ path: info.outputPath("message-search.png"), animations: "disabled" });

    await page.getByRole("tab", { name: "Commands", exact: true }).click();
    await expect(results.first()).toContainText("/help");
    await expect(results.first()).toContainText("List supported remote commands");
    expect(await dialog.boundingBox()).toEqual(box);
    await page.screenshot({ path: info.outputPath("commands.png"), animations: "disabled" });
    await input.fill("status");
    await input.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#message")).toHaveValue("/status");
    await expect(page.locator("#message")).toBeFocused();
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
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
