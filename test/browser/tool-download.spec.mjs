import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { readFile } from "node:fs/promises";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openWorkspaceControls } from "./panels.mjs";

const output = Array.from({ length: 100 }, (_, index) => `Result ${index}: recorded diagnostics for src/module-${index}.ts`).join("\n") +
  `\nPrivate fixture token: ${TEST_TOKEN}\nUTF-8: caf\u00e9 \u4fdd\u5b58\u5185\u5bb9`;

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

async function openCall(page, id = "badge-0") {
  await page.locator(`.tool-call[data-tool-call-id="${id}"] .tool-badge`).click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('#tool-dialog [data-tool-field="output"] pre')).toContainText(id === "badge-0" ? "UTF-8: caf\u00e9 \u4fdd\u5b58\u5185\u5bb9" : "Completed output for view");
}

test.beforeEach(async ({ request }) => {
  await control(request, "reset", { toolBadges: ["bash", "view"] });
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "badge-0", success: false, output, error: "Recorded fixture failure.", detailsCaptured: true, detailsRedacted: true,
  } });
});

for (const width of [1440, 390, 320]) {
  test.describe(`field download at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 320 ? 740 : width > 820 ? 1000 : 844 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("Save downloads the full displayed UTF-8 field without search markup or extra server reads", async ({ page }, info) => {
      let reads = 0;
      page.on("request", (request) => { if (request.url().includes("/tool-calls/")) reads++; });
      await login(page);
      await openCall(page);
      const dialog = page.locator("#tool-dialog");
      await expect(dialog.getByRole("button", { name: /^Save .* as text$/ })).toHaveCount(3);
      await dialog.getByRole("button", { name: "Find in output", exact: true }).click();
      const section = dialog.locator('[data-tool-field="output"]');
      const pre = section.locator("pre");
      await page.locator("#tool-find-input").fill("Result 4");
      await expect(pre.locator("mark")).toHaveCount(1);
      const displayed = await pre.textContent();
      expect(displayed).not.toContain(TEST_TOKEN);
      const before = reads;
      const save = section.getByRole("button", { name: "Save output as text", exact: true });
      if (width <= 820) {
        const bounds = await save.boundingBox();
        expect(bounds.width).toBeGreaterThanOrEqual(44);
        expect(bounds.height).toBeGreaterThanOrEqual(44);
      }
      const pending = page.waitForEvent("download");
      if (width <= 820) await save.tap();
      else await save.click();
      const download = await pending;
      expect(download.suggestedFilename()).toBe("abr-badge-0-output.txt");
      const path = info.outputPath("displayed-output.txt");
      await download.saveAs(path);
      expect(await download.failure()).toBeNull();
      expect(await readFile(path, "utf8")).toBe(displayed);
      await expect(section.locator(".tool-copy-feedback")).toHaveText("Output download requested");
      await expect(pre.locator("mark")).toHaveCount(1);
      await expect(page.locator("#tool-find-input")).toHaveValue("Result 4");
      expect(reads).toBe(before);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("field-save-light.png") });
      await page.locator("#tool-dialog-close").click();
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await openCall(page);
      await dialog.getByRole("button", { name: "Find in output", exact: true }).click();
      await expect(save).toBeVisible();
      await page.screenshot({ path: info.outputPath("field-save-dark.png") });
    });
  });
}

test("all recorded field types and a different call receive their own text filenames", async ({ page }, info) => {
  await login(page);
  await openCall(page);
  const dialog = page.locator("#tool-dialog");
  for (const field of ["arguments", "output", "error"]) {
    await dialog.getByRole("button", { name: `Find in ${field}`, exact: true }).click();
    const displayed = await dialog.locator(`[data-tool-field="${field}"] pre`).textContent();
    const pending = page.waitForEvent("download");
    await dialog.getByRole("button", { name: `Save ${field} as text`, exact: true }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe(`abr-badge-0-${field}.txt`);
    const path = info.outputPath(`${field}.txt`);
    await download.saveAs(path);
    expect(await readFile(path, "utf8")).toBe(displayed);
    await dialog.getByRole("button", { name: "Close tool search", exact: true }).click();
  }
  await page.locator("#tool-dialog-close").click();
  await openCall(page, "badge-1");
  await dialog.getByRole("button", { name: "Find in output", exact: true }).click();
  const pending = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Save output as text", exact: true }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("abr-badge-1-output.txt");
  const path = info.outputPath("other-call.txt");
  await download.saveAs(path);
  expect(await readFile(path, "utf8")).toBe("Completed output for view");
});

test("downloads retain the click-time snapshot after close and release their temporary URL", async ({ page, request }, info) => {
  await login(page);
  await openCall(page);
  await page.getByRole("button", { name: "Find in output", exact: true }).click();
  const displayed = await page.locator('#tool-dialog [data-tool-field="output"] pre').textContent();
  await page.evaluate(() => {
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    window.fieldDownloadUrls = new Set();
    window.fieldDownloadTypes = [];
    URL.createObjectURL = (blob) => {
      const url = create(blob);
      window.fieldDownloadUrls.add(url);
      window.fieldDownloadTypes.push(blob.type);
      return url;
    };
    URL.revokeObjectURL = (url) => { window.fieldDownloadUrls.delete(url); revoke(url); };
  });
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save output as text", exact: true }).click();
  const download = await pending;
  await page.locator("#tool-dialog-close").click();
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "badge-0", success: false, output: "A later output revision.", detailsCaptured: true,
  } });
  const path = info.outputPath("snapshot.txt");
  await download.saveAs(path);
  expect(await readFile(path, "utf8")).toBe(displayed);
  expect(await page.evaluate(() => window.fieldDownloadTypes)).toEqual(["text/plain;charset=utf-8"]);
  await expect.poll(() => page.evaluate(() => window.fieldDownloadUrls.size)).toBe(0);
  await expect(page.locator("#tool-dialog-body")).toHaveCount(0);
});

test("browser preparation errors remain explicit and leave Copy available", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await openCall(page);
  await page.getByRole("button", { name: "Find in output", exact: true }).click();
  const section = page.locator('#tool-dialog [data-tool-field="output"]');
  const displayed = await section.locator("pre").textContent();
  await page.evaluate(() => {
    URL.createObjectURL = () => { throw new DOMException("Blocked in fixture", "SecurityError"); };
  });
  await page.getByRole("button", { name: "Save output as text", exact: true }).click();
  await expect(section.locator(".tool-copy-feedback")).toContainText("could not start the download");
  await expect(section.locator(".tool-copy-feedback")).toBeVisible();
  await expect(section.locator("pre")).toHaveText(displayed);
  await page.screenshot({ path: info.outputPath("field-save-unavailable.png") });
  await page.getByRole("button", { name: "Copy output", exact: true }).click();
  await expect(section.locator(".tool-copy-feedback")).toHaveText("Output copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(displayed);
});
