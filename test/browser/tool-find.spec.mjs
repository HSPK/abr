import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openWorkspaceControls } from "./panels.mjs";

const output = Array.from({ length: 150 }, (_, index) => [11, 72, 113].includes(index)
  ? `Line ${index + 1}: ERR_RETRY_LIMIT [42] exceeded for the current request`
  : `Line ${index + 1}: INFO recorded payment processing diagnostic`).join("\n");

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#events .tool-toggle").click();
  await expect(page.locator(".tool-badge")).toHaveCount(2);
}

async function openOutput(page, id = "badge-0") {
  await page.locator(`.tool-call[data-tool-call-id="${id}"] .tool-badge`).click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator(`#tool-dialog [data-tool-field="output"] pre`)).not.toBeEmpty();
  await page.getByRole("button", { name: "Find in output", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Find in output", exact: true })).toBeVisible();
}

test.beforeEach(async ({ request }) => {
  await control(request, "reset", { toolBadges: ["bash", "view"] });
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "badge-0", success: false, output, error: "ERR_RETRY_LIMIT request failed.", detailsCaptured: true,
  } });
});

for (const width of [1440, 390, 320]) {
  test.describe(`local tool find at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 320 ? 740 : width > 820 ? 1000 : 844 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("find navigates literal matches without changing copied text or requesting more data", async ({ page, context }, info) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const reads = [];
      page.on("request", (request) => {
        if (request.url().includes("/tool-calls/") || request.url().includes("/search?")) reads.push(request.url());
      });
      await login(page);
      await openOutput(page);
      const dialog = page.locator("#tool-dialog");
      const pre = dialog.locator('[data-tool-field="output"] pre');
      const find = dialog.getByRole("searchbox", { name: "Find in output", exact: true });
      const count = dialog.locator("#tool-find-count");
      const next = dialog.getByRole("button", { name: "Next match in output", exact: true });
      const previous = dialog.getByRole("button", { name: "Previous match in output", exact: true });
      await expect(pre).toHaveText(output);
      const requests = reads.length;
      await find.fill("err_retry_limit");
      await expect(count).toHaveText("1 / 3");
      await expect(pre.locator(".tool-find-match")).toHaveText("ERR_RETRY_LIMIT");
      await next.click();
      await expect(count).toHaveText("2 / 3");
      await expect(pre.locator(".tool-find-match")).toBeInViewport({ ratio: 1 });
      if (width <= 360) {
        const queryBox = await find.boundingBox();
        const nextBox = await next.boundingBox();
        const available = await dialog.locator("#tool-dialog-find").evaluate((element) => {
          const style = getComputedStyle(element);
          return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        });
        expect(Math.abs(queryBox.width - available)).toBeLessThan(1);
        expect(nextBox.y).toBeGreaterThanOrEqual(queryBox.y + queryBox.height);
      }
      await page.screenshot({ path: info.outputPath("field-find-light.png") });
      await previous.click();
      await expect(count).toHaveText("1 / 3");
      await previous.click();
      await expect(count).toHaveText("3 / 3");
      await next.click();
      await expect(count).toHaveText("1 / 3");
      await find.press("Enter");
      await expect(count).toHaveText("2 / 3");
      await find.press("Shift+Enter");
      await expect(count).toHaveText("1 / 3");
      await find.fill("[42]");
      await expect(count).toHaveText("1 / 3");
      await expect(pre.locator(".tool-find-match")).toHaveText("[42]");
      await dialog.getByRole("button", { name: "Copy output", exact: true }).click();
      await expect(dialog.locator('[data-tool-field="output"] .tool-copy-feedback')).toHaveText("Output copied");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(output);
      await find.fill("not-present");
      await expect(count).toHaveText("No matches");
      await expect(next).toBeDisabled();
      await expect(previous).toBeDisabled();
      await expect(pre.locator("mark")).toHaveCount(0);
      await find.fill("");
      await expect(count).toBeHidden();
      expect(reads).toHaveLength(requests);
      await expect(page.locator("#session-search")).toHaveValue("");
      if (width <= 820) {
        for (const button of [next, previous]) expect((await button.boundingBox()).height).toBeGreaterThanOrEqual(44);
        await expect(find).toHaveCSS("font-size", "16px");
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.locator("#tool-dialog-close").click();
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await openOutput(page);
      await find.fill("ERR_RETRY_LIMIT");
      await next.click();
      await expect(count).toHaveText("2 / 3");
      await page.screenshot({ path: info.outputPath("field-find-dark.png") });
    });
  });
}

test("dense field matches create only one highlight and navigation reuses it without extra reads", async ({ page, context, request }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const dense = "a".repeat(16384);
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "badge-0", success: false, output: dense, detailsCaptured: true,
  } });
  let reads = 0;
  page.on("request", (request) => { if (request.url().includes("/tool-calls/")) reads++; });
  await login(page);
  await openOutput(page);
  const pre = page.locator('#tool-dialog [data-tool-field="output"] pre');
  await expect(pre).toHaveText(dense);
  const before = reads;
  await page.locator("#tool-find-input").fill("a");
  await expect(page.locator("#tool-find-count")).toHaveText("1 / 16384");
  await page.locator("#tool-find-previous").click();
  await expect(page.locator("#tool-find-count")).toHaveText("16384 / 16384");
  await expect(pre.locator("mark")).toHaveCount(1);
  expect(await pre.evaluate((element) => element.childNodes.length)).toBe(3);
  expect(await pre.locator("mark").evaluate((element) => element.previousSibling.textContent.length)).toBe(16383);
  await expect(pre.locator("mark")).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "Copy output", exact: true }).click();
  await expect(page.locator('[data-tool-field="output"] .tool-copy-feedback')).toHaveText("Output copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(dense);
  expect(reads).toBe(before);
});

test("find state survives live field replacement but clears on closing search and task changes", async ({ page, request }, info) => {
  let defer = false, release;
  await page.route("**/tool-calls/badge-0?**", async (route) => {
    const response = await route.fetch();
    if (defer) {
      defer = false;
      await new Promise((resolve) => { release = resolve; });
    }
    await route.fulfill({ response });
  });
  try {
    await login(page);
    await openOutput(page);
    const find = page.locator("#tool-find-input");
    const pre = page.locator('#tool-dialog [data-tool-field="output"] pre');
    await find.fill("err_retry_limit");
    await page.locator("#tool-find-next").click();
    await expect(page.locator("#tool-find-count")).toHaveText("2 / 3");
    await find.focus();
    await find.evaluate((element) => { window.savedFieldFind = element; });
    defer = true;
    const updated = `${output}\nLine 151: ERR_RETRY_LIMIT [42] recorded after refresh\nLine 152: ERR_RETRY_LIMIT again`;
    await control(request, "events", { type: "tool.execution_complete", data: {
      toolCallId: "badge-0", success: false, output: updated, detailsCaptured: true,
    } });
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator(".tool-reading-note")).toBeVisible();
    await expect(find).toHaveValue("err_retry_limit");
    await expect(find).toBeFocused();
    await expect(page.locator("#tool-find-count")).toBeHidden();
    await page.screenshot({ path: info.outputPath("find-during-refresh.png") });
    release(); release = undefined;
    await expect(pre).toHaveText(updated);
    await expect(page.locator("#tool-find-count")).toHaveText("2 / 5");
    await expect(pre.locator("mark")).toBeInViewport({ ratio: 1 });
    expect(await find.evaluate((element) => element === window.savedFieldFind)).toBe(true);
    await expect(find).toBeFocused();
    await find.press("Shift+Enter");
    await find.press("Shift+Enter");
    await expect(page.locator("#tool-find-count")).toHaveText("5 / 5");
    await control(request, "events", { type: "tool.execution_complete", data: {
      toolCallId: "badge-0", success: false, output, detailsCaptured: true,
    } });
    await expect(page.locator("#tool-find-count")).toHaveText("3 / 3");
    await page.locator("#tool-find-next").click();
    await expect(page.locator("#tool-find-count")).toHaveText("1 / 3");
    await page.getByRole("button", { name: "Close tool search", exact: true }).click();
    await expect(page.locator("#tool-dialog-find")).toBeHidden();
    await expect(find).toHaveValue("");
    await expect(pre.locator("mark")).toHaveCount(0);
    await page.getByRole("button", { name: "Find in output", exact: true }).click();
    await find.fill("ERR_RETRY_LIMIT");
    await page.locator("#tool-dialog-close").click();
    await openOutput(page, "badge-1");
    await expect(find).toHaveValue("");
    await expect(page.locator("#tool-find-count")).toBeHidden();
    await expect(pre.locator("mark")).toHaveCount(0);
  } finally { release?.(); }
});

test("search highlighting treats recorded HTML as text and preserves copy fidelity", async ({ page, context, request }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const text = '<b>literal</b> <script>window.__fieldFindUnsafe = 1</script> [42]';
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "badge-0", success: false, output: text, detailsCaptured: true,
  } });
  await login(page);
  await openOutput(page);
  const pre = page.locator('#tool-dialog [data-tool-field="output"] pre');
  await page.locator("#tool-find-input").fill("<script>");
  await expect(pre.locator("mark")).toHaveText("<script>");
  await expect(pre.locator("script, b")).toHaveCount(0);
  expect(await page.evaluate(() => window.__fieldFindUnsafe)).toBeUndefined();
  await page.getByRole("button", { name: "Copy output", exact: true }).click();
  await expect(page.locator('[data-tool-field="output"] .tool-copy-feedback')).toHaveText("Output copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
});
