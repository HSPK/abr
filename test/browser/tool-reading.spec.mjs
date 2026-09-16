import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openWorkspaceControls } from "./panels.mjs";

const output = Array.from({ length: 120 }, (_, index) =>
  `payment-retry.spec.ts:${index + 1}  recorded diagnostic output for the retry-budget check`).join("\n");

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".tool-badge")).toHaveCount(2);
}

async function openCall(page, id = "badge-0") {
  await page.locator(`.tool-call[data-tool-call-id="${id}"] .tool-badge`).click();
  await expect(page.locator('#tool-dialog [data-tool-field="output"] pre')).toHaveText(id === "badge-0" ? output : "Completed output for view");
}

test.beforeEach(async ({ request }) => {
  await control(request, "reset", { toolBadges: ["bash", "view"] });
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "badge-0", success: false, output, error: "Expected 3 retry attempts; observed 4.",
    detailsCaptured: true, detailsTruncated: true, detailsRedacted: true,
  } });
});

for (const width of [1440, 390, 320]) {
  test.describe(`expanded reading at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 320 ? 740 : width > 820 ? 1000 : 844 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("expansion increases reading space and restores the same recorded field without extra reads", async ({ page, context }, info) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      let reads = 0;
      page.on("request", (request) => { if (request.url().includes("/tool-calls/")) reads++; });
      await login(page);
      await page.evaluate(() => document.fonts.ready);
      const geometry = () => page.locator("#events").evaluate((element) => ({
        top: element.scrollTop, height: element.scrollHeight, rows: element.dataset.totalRows,
      }));
      const before = await geometry();
      await openCall(page);
      const dialog = page.locator("#tool-dialog");
      const field = dialog.locator('[data-tool-field="output"]');
      const pre = field.locator("pre");
      const normalHeight = await pre.evaluate((element) => element.clientHeight);
      await pre.hover();
      await page.mouse.wheel(0, 350);
      await expect.poll(() => pre.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      const top = await pre.evaluate((element) => element.scrollTop);
      const readsBefore = reads;
      const expand = field.getByRole("button", { name: "Expand output", exact: true });
      if (width <= 820) {
        expect((await expand.boundingBox()).height).toBeGreaterThanOrEqual(44);
        await expand.tap();
      } else await expand.click();
      await expect(dialog).toHaveClass(/is-field-expanded/);
      await expect(dialog.locator('[data-tool-field="arguments"]')).toBeHidden();
      await expect(dialog.locator('[data-tool-field="error"]')).toBeHidden();
      await expect(dialog.locator(".tool-metadata")).toBeHidden();
      await expect(dialog.locator(".tool-capture-note")).toContainText("truncated");
      await expect(dialog.locator(".tool-capture-note")).toContainText("redacted");
      await expect(dialog.locator(".tool-capture-note")).toBeInViewport({ ratio: 1 });
      expect(await pre.evaluate((element) => element.clientHeight)).toBeGreaterThan(normalHeight * (width <= 820 ? 2 : 1.5));
      const widths = await dialog.evaluate((element) => {
        const body = element.querySelector("#tool-dialog-body");
        const style = getComputedStyle(body);
        return {
          available: body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
          field: element.querySelector(".tool-field.is-expanded").getBoundingClientRect().width,
        };
      });
      expect(Math.abs(widths.field - widths.available)).toBeLessThan(1);
      expect(await pre.evaluate((element) => element.scrollTop)).toBe(top);
      await expect(field.locator(".tool-field-meta")).toHaveText("120 lines");
      await page.screenshot({ path: info.outputPath("expanded-output-light.png") });
      await field.getByRole("button", { name: "Copy output", exact: true }).click();
      await expect(field.locator(".tool-copy-feedback")).toHaveText("Output copied");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(output);
      await dialog.getByRole("button", { name: "Show all tool fields", exact: true }).click();
      await expect(dialog).not.toHaveClass(/is-field-expanded/);
      await expect(dialog.locator('[data-tool-field="arguments"]')).toBeVisible();
      await expect(dialog.locator('[data-tool-field="error"]')).toBeVisible();
      expect(await pre.evaluate((element) => element.clientHeight)).toBe(normalHeight);
      expect(await pre.evaluate((element) => element.scrollTop)).toBe(top);
      expect(reads).toBe(readsBefore);
      expect(await geometry()).toEqual(before);
      await page.locator("#tool-dialog-close").click();
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await openCall(page);
      await field.getByRole("button", { name: "Expand output", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      expect(await dialog.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
      })).toBe(true);
      await page.screenshot({ path: info.outputPath("expanded-output-dark.png") });
    });
  });
}

test("arguments and errors can expand, and mode resets on close or task changes", async ({ page }) => {
  await login(page);
  await openCall(page);
  const dialog = page.locator("#tool-dialog");
  for (const field of ["arguments", "error"]) {
    await dialog.getByRole("button", { name: `Expand ${field}`, exact: true }).click();
    await expect(dialog.locator(".tool-field.is-expanded")).toHaveAttribute("data-tool-field", field);
    await expect(dialog.locator(".tool-field:visible")).toHaveCount(1);
    await dialog.getByRole("button", { name: "Show all tool fields", exact: true }).click();
    await expect(dialog.locator(".tool-field:visible")).toHaveCount(3);
  }
  await dialog.getByRole("button", { name: "Expand output", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog).toHaveClass(/is-field-expanded/);
  await expect(dialog.getByRole("button", { name: "Show all tool fields", exact: true })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(dialog).not.toHaveClass(/is-field-expanded/);
  await expect(page.locator("#tool-dialog-body")).toBeEmpty();
  await openCall(page, "badge-1");
  await expect(dialog).not.toHaveClass(/is-field-expanded/);
  await expect(page.locator("#tool-dialog-restore")).toBeHidden();
  await expect(dialog.locator(".tool-field:visible")).toHaveCount(2);
});

test("expanded reading stays selected while updated details are loading", async ({ page, request }, info) => {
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
    await openCall(page);
    const dialog = page.locator("#tool-dialog");
    await dialog.getByRole("button", { name: "Expand output", exact: true }).click();
    defer = true;
    await control(request, "events", { type: "tool.execution_complete", data: {
      toolCallId: "badge-0", success: false, output: "Updated recorded output.", detailsCaptured: true,
    } });
    await expect.poll(() => typeof release).toBe("function");
    await expect(dialog).toHaveClass(/is-field-expanded/);
    await expect(dialog.locator(".tool-reading-note")).toContainText("Loading recorded output");
    await expect(dialog.locator(".tool-reading-note")).toBeVisible();
    await page.screenshot({ path: info.outputPath("expanded-output-loading.png") });
    release(); release = undefined;
    await expect(dialog.locator(".tool-field.is-expanded pre")).toHaveText("Updated recorded output.");
    await expect(dialog.locator(".tool-reading-note")).toBeHidden();
    await expect(dialog).toHaveClass(/is-field-expanded/);
  } finally { release?.(); }
});

test("an unavailable expanded field is explicit and All fields remains usable", async ({ page, request }, info) => {
  let omitOutput = false;
  await page.route("**/tool-calls/badge-0?**", (route) => omitOutput
    ? route.fulfill({ json: { status: "found", tool: { toolCallId: "badge-0", arguments: '{"path":"src/recovered.ts"}', detailsCaptured: true } } })
    : route.continue());
  await login(page);
  await openCall(page);
  const dialog = page.locator("#tool-dialog");
  await dialog.getByRole("button", { name: "Expand output", exact: true }).click();
  omitOutput = true;
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "badge-0", success: false, output: "A new output revision.", detailsCaptured: true,
  } });
  await expect(dialog.locator(".tool-reading-note")).toHaveText("No recorded output is available.");
  await expect(dialog).toHaveClass(/is-field-expanded/);
  await page.screenshot({ path: info.outputPath("expanded-output-unavailable.png") });
  await dialog.getByRole("button", { name: "Show all tool fields", exact: true }).click();
  await expect(dialog).not.toHaveClass(/is-field-expanded/);
  await expect(dialog.locator('[data-tool-field="arguments"] pre')).toHaveText('{"path":"src/recovered.ts"}');
  await expect(dialog.locator(".tool-reading-note")).toBeHidden();
});
