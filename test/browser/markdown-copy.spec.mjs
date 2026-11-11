import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

const tableText = "| Check | Result |\n| --- | --- |\n| Idempotency key | Preserved |\n| Retry budget | 3 attempts |";
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".markdown-table").first()).toBeVisible();
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: {} });
  expect(response.ok()).toBe(true);
});

test("table copy appears on hover or keyboard focus without moving the message", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  const table = page.locator(".markdown-table"), button = table.getByRole("button", { name: "Copy table", exact: true });
  await page.mouse.move(0, 0);
  await expect(button).toHaveCSS("opacity", "0");
  const before = await table.boundingBox();
  await table.hover();
  await expect(button).toHaveCSS("opacity", "1");
  await expect(button.locator("svg")).toHaveCSS("fill", "none");
  expect(await table.boundingBox()).toEqual(before);
  await page.screenshot({ path: info.outputPath("table-hover.png"), fullPage: true });
  await button.click();
  await expect(page.locator("#toast")).toHaveText("Table copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(tableText);
  await page.mouse.move(0, 0);
  await page.locator("#message").focus();
  await expect(button).toHaveCSS("opacity", "0");
  await button.focus();
  await expect(button).toHaveCSS("opacity", "1");
  await button.press("Enter");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(tableText);
});

test("copies the exact Markdown of each table, including formatting, links and escaped pipes", async ({ page, context, request }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const first = "| First | Value |\n| :--- | ---: |\n| **Bold** | `a\\|b` |\n| [Runbook](https://example.com/runbook) | line<br>two |";
  const second = "| Second | Value |\n| --- | --- |\n| Different | Entry |";
  const response = await request.post(`${CONTROL_URL}/events`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { prefix: `<table><tr><th>Legacy</th></tr><tr><td>HTML</td></tr></table>\n\n${first}\n\n${second}\n\n` } });
  expect(response.ok()).toBe(true);
  await login(page);
  for (const [heading, expected] of [["First", first], ["Second", second], ["Legacy", "| Legacy |\n| --- |\n| HTML |"]]) {
    const table = page.locator(".markdown-table").filter({ has: page.getByRole("columnheader", { name: heading, exact: true }) });
    await table.hover();
    await table.getByRole("button", { name: "Copy table", exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  }
  await expect(page.locator(".markdown table[data-abr-table]")).toHaveCount(0);
});

for (const mode of ["missing", "denied"]) test(`native copy fallback works when Clipboard API is ${mode}`, async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await page.evaluate(mode => {
    window.nativeClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: mode === "missing" ? undefined : {
      writeText: async () => { throw new DOMException("Synthetic API denial", "NotAllowedError"); },
    } });
  }, mode);
  const button = page.getByRole("button", { name: "Copy table", exact: true });
  await button.evaluate(element => element.addEventListener("mousedown", event => event.preventDefault()));
  await page.locator("#message").fill("Preserve my draft and selection.");
  await page.locator("#message").evaluate(element => { element.focus(); element.setSelectionRange(2, 9, "backward"); });
  await page.locator(".markdown-table").hover();
  await button.click();
  await expect(page.locator("#toast")).toHaveText("Table copied");
  expect(await page.evaluate(() => window.nativeClipboard.readText())).toBe(tableText);
  await expect(page.locator("#message")).toBeFocused();
  await expect(page.locator("#message")).toHaveValue("Preserve my draft and selection.");
  expect(await page.locator("#message").evaluate(element => [element.selectionStart, element.selectionEnd, element.selectionDirection])).toEqual([2, 9, "backward"]);
  await expect(page.locator(".clipboard-copy-buffer")).toHaveCount(0);
  await page.getByRole("button", { name: "Copy code", exact: true }).click();
  expect(await page.evaluate(() => window.nativeClipboard.readText())).toContain("const retryBudget = 3;");
});

test("fallback also copies within the focus-trapped session dialog", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await page.evaluate(() => {
    window.nativeClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  });
  await page.locator("#copy-session").click();
  await expect(page.locator("#session-copy-feedback")).toHaveText("Session ID copied");
  expect(await page.evaluate(() => window.nativeClipboard.readText())).toBe(PAYMENTS);
  await expect(page.locator("#copy-session")).toBeFocused();
  await expect(page.locator("#inspector-dialog")).toBeVisible();
  await expect(page.locator(".clipboard-copy-buffer")).toHaveCount(0);
});

test("tables copy on an actual insecure HTTP origin without Clipboard API access", async ({ page, context }) => {
  await page.route("http://clipboard.test/**", async route => {
    const request = route.request();
    const response = await route.fetch({
      url: request.url().replace("http://clipboard.test", "http://127.0.0.1:18789"),
      headers: { ...request.headers(), host: "clipboard.test" },
    });
    await route.fulfill({ response });
  });
  await page.routeWebSocket("ws://clipboard.test/**", socket => socket.close());
  await page.goto("http://clipboard.test/");
  expect(await page.evaluate(() => isSecureContext)).toBe(false);
  expect(await page.evaluate(() => typeof navigator.clipboard)).toBe("undefined");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator(".markdown-table").hover();
  await page.getByRole("button", { name: "Copy table", exact: true }).click();
  await expect(page.locator("#toast")).toHaveText("Table copied");
  await context.grantPermissions(["clipboard-read"], { origin: "http://127.0.0.1:18789" });
  const reader = await context.newPage();
  await reader.goto("http://127.0.0.1:18789/health");
  expect(await reader.evaluate(() => navigator.clipboard.readText())).toBe(tableText);
  await reader.close();
});

test.describe("touch tables", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("table copy stays visible and taps do not open the message context menu", async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await login(page);
    const button = page.getByRole("button", { name: "Copy table", exact: true });
    await expect(button).toHaveCSS("opacity", "1");
    await button.tap();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(tableText);
    await expect(page.getByRole("menu", { name: "Actions", exact: true })).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("table-touch.png"), fullPage: true });
  });
});
