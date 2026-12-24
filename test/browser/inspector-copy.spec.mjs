import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function openInspector(page) {
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-dialog")).toBeVisible();
  await page.locator("#inspector-dialog").evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep the selected draft.");
  await openInspector(page);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 844, 390, 320]) {
  test.describe(`session detail copy at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width !== 1440, isMobile: width !== 1440 });
    test("workspace and session copies stay silent without changing selection", async ({ page, context, request }, info) => {
      const cwd = "/workspace/project with spaces/service-api";
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await control(request, "session", { id: PAYMENTS, patch: { cwd } });
      await login(page);
      const copy = page.getByRole("button", { name: "Copy workspace path", exact: true });
      if (width !== 1440) expect((await copy.boundingBox()).height).toBeGreaterThanOrEqual(44);
      await copy.click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(cwd);
      await expect(page.locator("#workspace-copy-feedback")).toBeHidden();
      await expect(page.locator("#toast")).toBeHidden();
      const id = new URL(page.url()).pathname.split("/")[2];
      expect(id).toMatch(/^[\w-]{8}$/);
      await expect(page.locator("#inspector-session-id")).toHaveText(id);
      await page.locator("#copy-session").click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(id);
      await expect(page.locator("#session-copy-feedback")).toBeHidden();
      await expect(page.locator("#workspace-copy-feedback")).toBeHidden();
      await page.screenshot({ path: info.outputPath("inspector-copy-feedback.png"), fullPage: true });
      await expect(page.locator("#message")).toHaveValue("Keep the selected draft.");
      await expect(page.locator(".session-card[aria-pressed=true]")).toHaveAttribute("data-session-id", PAYMENTS);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  });
}

test("clipboard denial is inside the inspector and absent workspace data has no copy action", async ({ page, request }) => {
  await login(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async () => { throw new DOMException("Synthetic denial", "NotAllowedError"); },
    } });
    document.execCommand = () => false;
  });
  await page.locator("#copy-workspace").click();
  await expect(page.locator("#workspace-copy-feedback")).toContainText("Clipboard access was denied");
  await expect(page.locator("#toast")).toBeHidden();
  await control(request, "session", { id: PAYMENTS, patch: { cwd: "" } });
  await expect(page.locator("#copy-workspace")).toBeHidden();
  await expect(page.locator("#workspace-copy-feedback")).toBeHidden();
  await expect(page.locator("#target-path")).toHaveText("No workspace path");
});

test("late copy feedback cannot cross close/reopen or a changed workspace binding", async ({ page, request }) => {
  await login(page);
  await page.evaluate(() => {
    document.execCommand = () => false;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: () => new Promise((_, reject) => { window.finishInspectorCopy = reject; }),
    } });
  });
  await page.locator("#copy-session").click();
  await page.locator("#inspector-close").click();
  await openInspector(page);
  await page.evaluate(() => window.finishInspectorCopy());
  await expect(page.locator("#session-copy-feedback")).toBeHidden();
  await page.locator("#copy-workspace").click();
  await control(request, "session", { id: PAYMENTS, patch: { cwd: "/workspace/changed" } });
  await expect(page.locator("#target-path")).toHaveText("/workspace/changed");
  await page.evaluate(() => window.finishInspectorCopy());
  await expect(page.locator("#workspace-copy-feedback")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Keep the selected draft.");
});

test("a newer copy owns the feedback when clipboard completions arrive late", async ({ page }) => {
  await login(page);
  await page.evaluate(() => {
    window.inspectorCopies = [];
    document.execCommand = () => false;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: () => new Promise((_, reject) => window.inspectorCopies.push(reject)),
    } });
  });
  await page.locator("#copy-session").click();
  await page.locator("#copy-workspace").click();
  await page.evaluate(() => window.inspectorCopies[0]());
  await expect(page.locator("#session-copy-feedback")).toBeHidden();
  await expect(page.locator("#workspace-copy-feedback")).toBeHidden();
  await page.evaluate(() => window.inspectorCopies[1]());
  await expect(page.locator("#workspace-copy-feedback")).toContainText("Clipboard access was denied");
});
