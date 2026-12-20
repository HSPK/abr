import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openWorkspaceControls } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#events .tool-toggle").first().click();
  await expect(page.locator(".tool-badge").first()).toBeVisible();
}
test.beforeEach(async ({ request }) => { await control(request, "reset", { toolBadges: ["view", "bash"] }); });

test("task details use one focus-contained modal without reflowing the timeline", async ({ page }, info) => {
  await login(page);
  await page.evaluate(async () => { await document.fonts.ready; });
  const geometry = () => page.locator("#events").evaluate((element) => ({
    top: element.scrollTop, height: element.scrollHeight, rows: element.dataset.totalRows,
    tools: [...element.querySelectorAll(".tool-badge")].map((node) => ({ top: node.getBoundingClientRect().top, left: node.getBoundingClientRect().left })),
  }));
  const before = await geometry();
  const badge = page.locator('.tool-call[data-tool-call-id="badge-0"] .tool-badge');
  await badge.click();
  const dialog = page.locator("#tool-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".tool-overview")).toContainText("badge-0");
  await expect(dialog.locator(".tool-field")).toHaveCount(0);
  await expect(page.locator("#events .tool-body")).toHaveCount(0);
  expect(await geometry()).toEqual(before);
  await expect(page.locator("#tool-dialog-close")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.activeElement.closest('[role="dialog"]')?.id)).toBe("tool-dialog");
  await page.keyboard.press("Tab");
  await expect(page.locator("#tool-dialog-close")).toBeFocused();
  await page.screenshot({ path: info.outputPath("task-detail-modal.png") });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(badge).toBeFocused();
  await expect(dialog.locator(".tool-body")).toHaveCount(0);
  expect(await geometry()).toEqual(before);
  await badge.click();
  await page.mouse.click(4, 4);
  await expect(dialog).toBeHidden();
});

test("recorded tool fields copy their full displayed text without extra reads or timeline changes", async ({ page, context, request }, info) => {
  await control(request, "reset", { toolBadges: ["view", "bash", "rg"] });
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "badge-2", success: false, detailsCaptured: true,
    output: `${"Recorded public output.\n".repeat(200)}${TEST_TOKEN}\nFinal recorded line.`,
    error: "<b>Fixture failure</b>",
  } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  let detailReads = 0;
  page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailReads++; });
  await login(page);
  await page.evaluate(() => document.fonts.ready);
  const geometry = () => page.locator("#events").evaluate((element) => ({
    top: element.scrollTop, height: element.scrollHeight, rows: element.dataset.totalRows,
  }));
  const before = await geometry();
  await page.locator('.tool-call[data-tool-call-id="badge-2"] .tool-badge').click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  const dialog = page.locator("#tool-dialog");
  await expect(dialog.locator('[data-tool-field="output"] pre')).toContainText("Final recorded line.");
  const reads = detailReads;
  expect(reads).toBe(1);
  for (const field of ["arguments", "output", "error"]) {
    const section = dialog.locator(`[data-tool-field="${field}"]`);
    const displayed = await section.locator("pre").textContent();
    if (field === "output") {
      expect(displayed.length).toBeGreaterThan(2048);
      expect(displayed).not.toContain(TEST_TOKEN);
    }
    await section.getByRole("button", { name: `Copy ${field}`, exact: true }).click();
    await expect(section.locator(".tool-copy-feedback")).toHaveText(`${field[0].toUpperCase()}${field.slice(1)} copied`);
    await expect(section.locator(".tool-copy-feedback")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(displayed);
  }
  expect(detailReads).toBe(reads);
  expect(await geometry()).toEqual(before);
  await expect(dialog.locator('[data-tool-field="error"] pre b')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("tool-field-copied.png") });
  await page.locator("#tool-dialog-close").click();
  await expect(dialog.locator(".tool-field-copy, .tool-copy-feedback")).toHaveCount(0);
});

test("clipboard denial is visible inside the task dialog without losing recorded text", async ({ page }, info) => {
  await login(page);
  await page.locator('.tool-call[data-tool-call-id="badge-0"] .tool-badge').click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  const section = page.locator('#tool-dialog [data-tool-field="output"]');
  await expect(section.locator("pre")).toHaveText("Completed output for view");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async () => { throw new DOMException("Clipboard denied by fixture", "NotAllowedError"); },
    } });
    document.execCommand = () => false;
  });
  await section.getByRole("button", { name: "Copy output", exact: true }).click();
  await expect(section.locator(".tool-copy-feedback")).toContainText("Clipboard access was denied");
  await expect(section.locator(".tool-copy-feedback")).toBeVisible();
  await expect(section.locator("pre")).toHaveText("Completed output for view");
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await expect(page.locator("#toast")).toBeHidden();
  await page.screenshot({ path: info.outputPath("clipboard-denied.png") });
});

test("late clipboard feedback cannot describe changed content or a different task", async ({ page, request }) => {
  await login(page);
  await page.locator('.tool-call[data-tool-call-id="badge-0"] .tool-badge').click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  const section = page.locator('#tool-dialog [data-tool-field="output"]');
  await expect(section.locator("pre")).toHaveText("Completed output for view");
  await page.evaluate(() => {
    window.__copyWrites = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: (text) => {
        window.__copyWrites.push(text);
        return new Promise((resolve) => { window.__finishCopy = resolve; });
      },
    } });
  });
  await section.getByRole("button", { name: "Copy output", exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof window.__finishCopy)).toBe("function");
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "badge-0", success: true, output: "Newer recorded output", detailsCaptured: true,
  } });
  await expect(section.locator("pre")).toHaveText("Newer recorded output");
  await page.evaluate(() => { window.__finishCopy(); delete window.__finishCopy; });
  await expect(section.locator(".tool-copy-feedback")).toBeHidden();

  await section.getByRole("button", { name: "Copy output", exact: true }).press("Enter");
  await expect.poll(() => page.evaluate(() => typeof window.__finishCopy)).toBe("function");
  await page.locator("#tool-dialog-close").click();
  await page.locator('.tool-call[data-tool-call-id="badge-1"] .tool-badge').click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(section.locator("pre")).toHaveText("Completed output for bash");
  await page.evaluate(() => { window.__finishCopy(); delete window.__finishCopy; });
  await expect(page.locator("#tool-dialog .tool-copy-feedback:visible")).toHaveCount(0);
  expect(await page.evaluate(() => window.__copyWrites)).toEqual(["Completed output for view", "Newer recorded output"]);
});

for (const width of [1440, 960, 390, 320]) {
  test(`long tool output keeps bounded fields accessible in the narrow dialog at ${width}px`, async ({ page, context, request }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height: width === 320 ? 740 : width >= 960 ? 1000 : 844 });
    const args = JSON.stringify({ command: "npm run test -- payments", cwd: "/workspace/services/payments", args: ["--runInBand", "--verbose"], timeoutMs: 30000 }, null, 2);
    const output = Array.from({ length: 120 }, (_, index) => `payment-retry.spec.ts:${index + 1}  observed retry attempt with an unchanged idempotency key`).join("\n");
    const error = "FAIL payment retry budget\nExpected: 3 attempts\nReceived: 4 attempts";
    await control(request, "events", { type: "tool.execution_start", data: { toolCallId: "layout-call", toolName: "bash", arguments: args, detailsCaptured: true } });
    await control(request, "events", { type: "tool.execution_complete", data: { toolCallId: "layout-call", success: false, output, error, detailsCaptured: true } });
    await login(page);
    await page.locator('.tool-call[data-tool-call-id="layout-call"] .tool-badge').click();
    await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
    const dialog = page.locator("#tool-dialog");
    const outputPre = dialog.locator('[data-tool-field="output"] pre');
    await expect(outputPre).toHaveText(output);
    await expect(dialog.locator('[data-tool-field="output"] .tool-field-meta')).toHaveText("120 lines");
    await dialog.locator('[data-tool-field="error"]').scrollIntoViewIfNeeded();
    await expect(dialog.locator('[data-tool-field="error"]')).toBeInViewport({ ratio: 1 });
    const bounds = await dialog.evaluate((element) => {
      const args = element.querySelector('[data-tool-field="arguments"]').getBoundingClientRect();
      const output = element.querySelector('[data-tool-field="output"]').getBoundingClientRect();
      const body = element.querySelector("#tool-dialog-body").getBoundingClientRect();
      const error = element.querySelector('[data-tool-field="error"]').getBoundingClientRect();
      const rect = element.getBoundingClientRect();
      return { args: { right: args.right, top: args.top, bottom: args.bottom }, output: { left: output.left, top: output.top },
        errorVisible: error.top >= body.top && error.bottom <= body.bottom, fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight };
    });
    expect(bounds.fits).toBe(true);
    expect(bounds.errorVisible).toBe(true);
    expect(bounds.output.top).toBeGreaterThan(bounds.args.bottom);
    await page.screenshot({ path: info.outputPath("responsive-tool-light.png") });
    await outputPre.hover();
    await page.mouse.wheel(0, 10000);
    await expect.poll(() => outputPre.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect.poll(() => outputPre.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThan(2);
    await dialog.getByRole("button", { name: "Copy output", exact: true }).click();
    await expect(dialog.locator('[data-tool-field="output"] .tool-copy-feedback')).toHaveText("Output copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(output);
    await page.locator("#tool-dialog-close").click();
    await openWorkspaceControls(page);
    await page.locator("#theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.keyboard.press("Escape");
    await page.locator('.tool-call[data-tool-call-id="layout-call"] .tool-badge').click();
    await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
    await expect(outputPre).toHaveText(output);
    await page.screenshot({ path: info.outputPath("responsive-tool-dark.png") });
  });
}

test("late recovered fields retain canonical order when the detail layout gains a second column", async ({ page }) => {
  let reads = 0;
  await page.route("**/tool-calls/badge-0?**", (route) => {
    reads++;
    return route.fulfill({ json: reads === 1
      ? { status: "unavailable", tool: { toolCallId: "badge-0", output: "Recorded output" }, error: "More fields are temporarily unavailable" }
      : { status: "found", tool: { toolCallId: "badge-0", arguments: '{"path":"src/fixture.ts"}', output: "Recorded output", error: "Recorded error" } } });
  });
  await login(page);
  await page.locator('.tool-call[data-tool-call-id="badge-0"] .tool-badge').click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  const fields = page.locator("#tool-dialog .tool-fields");
  await expect(fields.locator(".tool-field")).toHaveCount(1);
  await expect(fields.locator(".tool-field")).toHaveAttribute("data-tool-field", "output");
  await page.getByRole("button", { name: "Retry details", exact: true }).click();
  await expect(fields.locator(".tool-field")).toHaveCount(3);
  expect(await fields.locator(".tool-field").evaluateAll((elements) => elements.map((element) => element.dataset.toolField))).toEqual(["arguments", "output", "error"]);
  await expect(fields.locator('[data-tool-field="arguments"] .tool-field-meta')).toHaveText("1 line");
  expect(reads).toBe(2);
});

test("late detail responses never overwrite a different task's modal", async ({ page }) => {
  await login(page);
  let release;
  await page.route("**/tool-calls/badge-0?**", async (route) => {
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await page.locator('.tool-call[data-tool-call-id="badge-0"] .tool-badge').click();
    await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
    await expect.poll(() => typeof release).toBe("function");
    await page.locator("#tool-dialog-close").click();
    await page.locator('.tool-call[data-tool-call-id="badge-1"] .tool-badge').click();
    await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
    await expect(page.locator("#tool-dialog")).toHaveAttribute("data-tool-call-id", "badge-1");
    await expect(page.locator("#tool-dialog")).toContainText("Completed output for bash");
    release();
    release = undefined;
    await page.waitForTimeout(150);
    await expect(page.locator("#tool-dialog")).toHaveAttribute("data-tool-call-id", "badge-1");
    await expect(page.locator("#tool-dialog")).not.toContainText("src/fixture-0.ts");
  } finally { release?.(); }
});

for (const action of ["close", "sign out in another tab"]) {
  test(`pending details stay hidden after ${action}`, async ({ page, context }) => {
    await login(page);
    let release;
    await page.route("**/tool-calls/badge-0?**", async (route) => {
      const response = await route.fetch();
      await new Promise((resolve) => { release = resolve; });
      await route.fulfill({ response });
    });
    try {
      await page.locator('.tool-call[data-tool-call-id="badge-0"] .tool-badge').click();
      await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
      await expect.poll(() => typeof release).toBe("function");
      if (action === "close") await page.locator("#tool-dialog-close").click();
      else {
        const other = await context.newPage();
        await other.goto("/");
        await expect(other.locator("#app")).toBeVisible();
        await openWorkspaceControls(other);
        await other.getByRole("button", { name: "Sign out", exact: true }).click();
        await expect(page.locator("#auth-screen")).toBeVisible();
        await other.close();
      }
      await expect(page.locator("#tool-dialog")).toBeHidden();
      release();
      release = undefined;
      await page.waitForTimeout(150);
      await expect(page.locator("#tool-dialog")).toBeHidden();
      await expect(page.locator("#tool-dialog-body, #tool-dialog-title")).toHaveCount(0);
    } finally { release?.(); }
  });
}

test("user and Copilot sections use distinct speaker labels on an aligned, unfilled timeline", async ({ page }, info) => {
  await login(page);
  await expect(page.locator("#events .event.user .event-label").first()).toHaveText("Fixture User");
  await expect(page.locator('#events [data-speaker="copilot"] .event-label').first()).toHaveText("Fixture model");
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
    const sections = await page.evaluate(() => {
      const user = document.querySelector(".event.user");
      const assistant = document.querySelector(".event.assistant");
      return {
        user: getComputedStyle(user).backgroundColor,
        copilot: getComputedStyle(assistant).backgroundColor,
        userLeft: user.querySelector(".event-content").getBoundingClientRect().left,
        copilotLeft: assistant.querySelector(".markdown").getBoundingClientRect().left,
      };
    });
    expect(sections.user).toBe("rgba(0, 0, 0, 0)");
    expect(sections.copilot).toBe(sections.user);
    expect(sections.userLeft).toBe(sections.copilotLeft);
    await page.screenshot({ path: info.outputPath(`speaker-sections-${theme}.png`) });
  }
});

test.describe("mobile task details", () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  test("recorded fields have touch-sized copy controls and visible in-dialog feedback", async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await login(page);
    await page.locator(".tool-badge").first().tap();
    await page.getByRole("tab", { name: "Arguments & Output", exact: true }).tap();
    const section = page.locator('#tool-dialog [data-tool-field="output"]');
    await expect(section.locator("pre")).toHaveText("Completed output for view");
    const copy = section.getByRole("button", { name: "Copy output", exact: true });
    const bounds = await copy.boundingBox();
    expect(bounds.width).toBeGreaterThanOrEqual(44);
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    await copy.tap();
    await expect(section.locator(".tool-copy-feedback")).toHaveText("Output copied");
    await expect(section.locator(".tool-copy-feedback")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Completed output for view");
    await page.screenshot({ path: info.outputPath("tool-copy-mobile.png") });
  });

  test("the task dialog fits the screen and returns focus to its capsule", async ({ page }) => {
    await login(page);
    const badge = page.locator(".tool-badge").first();
    await badge.tap();
    await expect(page.locator("#tool-dialog")).toBeVisible();
    const bounds = await page.locator("#tool-dialog").evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight };
    });
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(bounds.width);
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.height);
    await page.locator("#tool-dialog-close").tap();
    await expect(badge).toBeFocused();
    await expect(page.locator("#events .tool-body")).toHaveCount(0);
  });
});
