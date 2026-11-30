import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, MACHINE } from "./fixtures.mjs";
import { pathToFileURL } from "node:url";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true); return response.json();
}
async function setup(page, request, format) {
  await control(request, "reset");
  const response = await request.post(`/api/machines/${MACHINE}/workspace`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { operation: "info" },
  });
  const { root } = await response.json(), path = `${root}/reports/interactive.html`;
  const href = format === "relative" ? "./reports/interactive.html" : format === "file" ? pathToFileURL(path).href : path;
  await control(request, "session", { id: PAYMENTS, patch: { cwd: root } });
  await control(request, "events", { id: PAYMENTS, type: "assistant.message", prefix: `[Open report](${href})`, count: 1 });
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Preserved draft");
  return { root, path };
}
for (const [width, format] of [[1440, "relative"], [390, "file"], [1440, "absolute"]]) {
  test(`raw ${format} file links open in a separate origin without a report wrapper at ${width}px`, async ({ page, context, request }, info) => {
    await page.setViewportSize({ width, height: 900 }); await setup(page, request, format);
    const link = page.getByRole("link", { name: "Open report", exact: true });
    const opened = context.waitForEvent("page"); await link.click(); const report = await opened;
    try {
      await report.setViewportSize({ width, height: 900 }); await report.waitForURL(/\/files\/[^/]+\/interactive\.html/);
      expect(new URL(report.url()).origin).not.toBe(new URL(page.url()).origin);
      await expect(report.locator("iframe,#report-title,#report-status,#report-reload")).toHaveCount(0);
      await expect(report.getByRole("heading", { name: "Interactive local report" })).toBeVisible();
      await expect(report.locator("#inline")).toHaveText("Inline JavaScript ready");
      await expect(report.locator("#external-script")).toHaveText("Local JavaScript ready");
      await expect(report.locator("#data")).toHaveText("Local report data");
      await expect(report.locator("#chart")).toHaveCSS("color", "rgb(12, 34, 56)");
      await expect.poll(() => report.locator("#local-image").evaluate(image => image.naturalWidth)).toBe(12);
      await report.getByRole("button", { name: "Increment" }).click(); await expect(report.locator("#count")).toHaveText("1");
      expect(await report.evaluate(() => window.opener)).toBe(null);
      await expect(report.locator("#isolation")).toHaveText("Separate origin");
      expect(await report.evaluate(() => document.cookie.includes("abr_session"))).toBe(false);
      await report.screenshot({ path: info.outputPath("raw-report.png"), animations: "disabled" });
      await expect(page.locator("#message")).toHaveValue("Preserved draft");
      await report.reload(); await expect(report.locator("#count")).toHaveText("0");
    } finally { await report.close(); }
  });
}
test("raw serving supports modules, root-relative resources, browser APIs and files larger than 1 MiB", async ({ page, context, request }) => {
  const { root } = await setup(page, request, "relative");
  await control(request, "events", { id: PAYMENTS, type: "assistant.message", prefix: `[Large report](${root}/reports/large.html)`, count: 1 });
  const opened = context.waitForEvent("page"); await page.getByRole("link", { name: "Large report", exact: true }).click(); const report = await opened;
  try {
    await expect(report.locator("#module-result")).toHaveText("Module ready");
    await expect(report.locator("#root-data")).toHaveText("Local report data");
    await expect(report.locator("#large-tail")).toHaveText("End of large original file");
    await report.evaluate(() => localStorage.setItem("report-test", "works"));
    expect(await report.evaluate(() => localStorage.getItem("report-test"))).toBe("works");
    expect(await page.evaluate(() => localStorage.getItem("report-test"))).toBe(null);
    const data = await report.evaluate(async () => {
      const response = await fetch(location.href);
      return { bytes: (await response.arrayBuffer()).byteLength, csp: response.headers.get("content-security-policy") };
    });
    expect(data.bytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(data.csp).toBe(null);
  } finally { await report.close(); }
});
test("file-serving origin is authenticated and does not expose abr APIs", async ({ page, context, request }) => {
  await setup(page, request, "relative");
  const opened = context.waitForEvent("page"); await page.getByRole("link", { name: "Open report", exact: true }).click(); const report = await opened;
  try {
    await report.waitForURL(/\/files\//);
    const source = report.url();
    expect((await request.get(new URL("/api/sessions", source).href)).status()).toBe(401);
    expect(await report.evaluate(async () => (await fetch("/api/sessions")).status)).toBe(404);
    expect(await report.evaluate(async origin => {
      try { await fetch(`${origin}/api/sessions`, { credentials: "include" }); return false; } catch { return true; }
    }, new URL(page.url()).origin)).toBe(true);
    await context.clearCookies(); await report.reload();
    await expect(report.locator("body")).toContainText("Sign in to abr");
  } finally { await report.close(); }
});
