import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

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
}
async function expectMeter(meter, value, max, fillPercent) {
  await expect(meter).toHaveAttribute("aria-valuenow", String(value));
  await expect(meter).toHaveAttribute("aria-valuemin", "0");
  await expect(meter).toHaveAttribute("aria-valuemax", String(max));
  const fill = await meter.evaluate(track =>
    track.firstElementChild.getBoundingClientRect().width / track.getBoundingClientRect().width * 100);
  expect(fill).toBeCloseTo(fillPercent, 1);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });
test("unknown effort is not inferred from catalogue defaults and zero duration has no invented throughput", async ({ page, request }) => {
  await control(request, "session", { id: PAYMENTS, patch: {
    models: [{ id: "gpt-fixture", name: "Fixture model", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" }],
    usage: { lastCall: { outputTokens: 0, durationMs: 0, reportedAt: new Date().toISOString() } },
  } });
  await login(page);
  await page.locator("#model-settings").click();
  await page.locator("#usage-toggle").click();
  await expect(page.locator(".composer-effort")).toHaveAttribute("aria-label", "Reasoning effort not reported");
  await expect(page.locator('[aria-label="Request duration"]')).toHaveText("0 ms");
  await expect(page.locator('[aria-label="Average output speed"]')).toHaveText("—");
});
for (const width of [1440, 390, 320]) {
  test(`request metrics, current effort and the tier selector at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const reportedAt = "2026-11-05T18:27:15.000Z";
    await control(request, "session", { id: PAYMENTS, patch: { reasoningEffort: "high",
      models: [{ id: "gpt-fixture", name: "Fixture model", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] }],
      usage: { context: { currentTokens: 20000, tokenLimit: 100000, reportedAt },
        lastCall: { model: "gpt-fixture", inputTokens: 5000, outputTokens: 1000, cacheReadTokens: 4000, durationMs: 20000, reportedAt } },
    } });
    await login(page);
    await expect(page.locator("#model-settings .icon-chevron")).toBeVisible();
    await page.locator("#model-settings").click();
    await expect(page.locator("#interrupt .ui-icon")).toHaveCSS("width", "15px");
    await page.locator("#usage-toggle").click();
    await expect(page.locator(".composer-effort")).toHaveText("high");
    const tip = page.locator(".composer-popover");
    await expect(tip).toContainText("20.0 s");
    await expect(tip).toContainText("50.0 token/s");
    const quota = tip.getByRole("region", { name: "Quota usage", exact: true });
    await expect(tip.locator(".usage-details > section").nth(1)).toHaveAttribute("aria-label", "Quota usage");
    await expect(quota.getByRole("heading")).toHaveText("Quota usage");
    await expect(quota).toContainText("25 / 100 requests");
    await expect(quota).not.toContainText("GitHub Copilot");
    await expect(quota).not.toContainText("premium_interactions");
    await expect(quota).not.toContainText("Work quota");
    await expect(quota).not.toContainText("Reported by Copilot");
    const quotaBar = quota.getByRole("meter", { name: "Quota used", exact: true });
    const contextBar = tip.getByRole("meter", { name: "Context window used", exact: true });
    await expectMeter(quotaBar, 25, 100, 25);
    await expectMeter(contextBar, 20000, 100000, 20);
    expect(await quotaBar.evaluate(element => getComputedStyle(element).height))
      .toBe(await contextBar.evaluate(element => getComputedStyle(element).height));
    await expect(quota.getByRole("button", { name: "Refresh quota" })).toBeVisible();
    await expect(tip.locator("time")).toHaveCount(1);
    await expect(tip.locator(".usage-heading time")).toHaveAttribute("datetime", reportedAt);
    await expect(tip.locator(".usage-counts dt")).toHaveText(["Time / speed", "Tokens", "Cache"]);
    const timing = await tip.locator(".usage-timing").evaluate(element => {
      const time = element.querySelector('[aria-label="Request duration"]').getBoundingClientRect();
      const speed = element.querySelector('[aria-label="Average output speed"]').getBoundingClientRect();
      return Math.abs(time.y - speed.y);
    });
    expect(timing).toBeLessThan(1);
    expect((await tip.boundingBox()).width).toBeLessThanOrEqual(280);
    await expect(tip.locator(".usage-counts dd").first()).toHaveCSS("text-align", "right");
    const rights = await tip.locator(".usage-counts dd").evaluateAll(items => items.map(item => item.getBoundingClientRect().right));
    expect(Math.max(...rights) - Math.min(...rights)).toBeLessThan(1);
    await page.screenshot({ path: info.outputPath("request-metrics.png"), animations: "disabled" });
    await control(request, "session", { id: PAYMENTS, patch: {
      usage: { context: { currentTokens: 120000, tokenLimit: 100000, reportedAt: "2026-11-05T18:28:15.000Z" } },
    } });
    await expectMeter(contextBar, 120000, 120000, 100);
    await page.keyboard.press("Escape");
    await page.locator("#model-settings").click();
    await expect(page.getByRole("radio", { name: "high", exact: true })).toBeChecked();
    await page.getByRole("radio", { name: "medium", exact: true }).check();
    await expect(page.getByRole("radio", { name: "medium", exact: true })).toBeChecked();
    await page.getByRole("radio", { name: "medium", exact: true }).press("ArrowDown");
    await expect(page.getByRole("radio", { name: "high", exact: true })).toBeChecked();
    await page.getByRole("radio", { name: "high", exact: true }).press("ArrowUp");
    await expect(page.getByRole("radio", { name: "medium", exact: true })).toBeChecked();
    await page.screenshot({ path: info.outputPath("effort-tier.png"), animations: "disabled" });
    await page.getByRole("button", { name: "Use model", exact: true }).click();
    await expect(page.locator("#message")).toHaveValue("");
    await expect.poll(async () => (await control(request, "commands")).commands.at(-1)?.text).toBe("/model gpt-fixture --reasoning medium");
    await expect(page.locator("#command-feedback")).toBeHidden();
    await page.getByRole("button", { name: "Change model", exact: true }).click();
    await expect(page.getByRole("radio", { name: "high", exact: true })).toBeChecked();
  });
}

test("quota refresh only shows Copilot premium interactions and never substitutes another quota", async ({ page, request }) => {
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "quota", total: 4, truncated: false, rows: [
    { id: "legacy", used: 999, limit: 1000 },
    { id: "chat", label: "GitHub Copilot · chat", used: 888, limit: 1000 },
    { id: "other", label: "Other Provider · premium_interactions", used: 777, limit: 1000 },
    { id: "premium", label: "GitHub Copilot · premium_interactions", quantityKind: "authoritative_budget",
      observation: "account_snapshot", unit: "requests", used: 0, limit: 100, remainingPercentage: 100 },
  ] } });
  await login(page);
  await page.locator("#model-settings").click();
  await page.locator("#usage-toggle").click();
  const quota = page.getByRole("region", { name: "Quota usage", exact: true });
  await expect(quota).toContainText("0 / 100 requests");
  await expect(quota).not.toContainText("999");
  await expect(quota).not.toContainText("888");
  await expect(quota).not.toContainText("777");
  const meter = quota.getByRole("meter", { name: "Quota used", exact: true });
  await expectMeter(meter, 0, 100, 0);
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "quota", total: 1, truncated: false,
    rows: [{ id: "premium", label: "GitHub Copilot · premium_interactions", quantityKind: "authoritative_budget",
      observation: "account_snapshot", unit: "requests", used: 30, limit: 50, remainingPercentage: 40 }] } });
  await quota.getByRole("button", { name: "Refresh quota" }).click();
  await expect(quota).toContainText("30 / 50 requests");
  await expectMeter(meter, 60, 100, 60);
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "quota", total: 1, truncated: false,
    rows: [{ id: "chat", label: "GitHub Copilot · chat", used: 888, limit: 1000 }] } });
  await quota.getByRole("button", { name: "Refresh quota" }).click();
  await expect(quota).toContainText("Quota not reported");
  await expect(quota.getByRole("meter")).toHaveCount(0);
  await expect(quota).not.toContainText("888");
});

test("premium quota retains unlimited and unavailable states without inventing a usage bar", async ({ page, request }) => {
  const setQuota = row => control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "quota", total: 1, truncated: false,
    rows: [{ id: "premium", label: "GitHub Copilot · premium_interactions", ...row }] } });
  await setQuota({ quantityKind: "authoritative_budget", unlimited: true, used: 15, remainingPercentage: 100 });
  await login(page);
  await page.locator("#model-settings").click();
  await page.locator("#usage-toggle").click();
  const quota = page.getByRole("region", { name: "Quota usage", exact: true });
  await expect(quota).toContainText("15 used · Unlimited");
  await expect(quota.getByRole("meter")).toHaveCount(0);
  await setQuota({ quantityKind: "authoritative_budget", acquisition: "failed" });
  await quota.getByRole("button", { name: "Refresh quota" }).click();
  await expect(quota).toContainText("Unavailable");
  await expect(quota).not.toContainText("Unlimited");
  await expect(quota.getByRole("meter")).toHaveCount(0);
  await setQuota({ quantityKind: "advisory_balance", available: 20, unit: "requests" });
  await quota.getByRole("button", { name: "Refresh quota" }).click();
  await expect(quota).toContainText("Available: 20 requests · Advisory");
  await expect(quota.getByRole("meter")).toHaveCount(0);
});

for (const width of [1440, 390]) test(`tool overview is flat and only the payload tab loads content at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  let reads = 0;
  page.on("request", item => { if (item.url().includes("/tool-calls/")) reads++; });
  await login(page);
  await page.locator(".tool-badge").click();
  const dialog = page.locator("#tool-dialog");
  await expect(dialog.locator(".tool-overview")).toContainText("tool-1");
  await expect(dialog.locator(".tool-overview")).toContainText("bash");
  await expect(dialog.locator(".tool-overview dt")).toHaveText(["Name", "Status", "Call ID", "Started", "Finished", "Duration"]);
  await expect(dialog.locator(".tool-field, details")).toHaveCount(0);
  expect(reads).toBe(0);
  await control(request, "events", { type: "tool.execution_complete", data: { toolCallId: "tool-1", success: false, output: "Updated payload", detailsCaptured: true } });
  await expect(dialog.locator(".tool-status")).toHaveText("Failed");
  await page.screenshot({ path: info.outputPath("tool-overview.png"), animations: "disabled" });
  expect(reads).toBe(0);
  await dialog.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(dialog.locator('[data-tool-field="arguments"]')).toContainText("npm test");
  await expect(dialog.locator('[data-tool-field="output"]')).toContainText("Updated payload");
  expect(reads).toBe(1);
  await page.screenshot({ path: info.outputPath("tool-payload.png"), animations: "disabled" });
  await dialog.getByRole("tab", { name: "Details", exact: true }).click();
  await expect(dialog.locator(".tool-field")).toHaveCount(0);
  await control(request, "events", { type: "tool.execution_complete", data: { toolCallId: "tool-1", success: true, output: "Later payload", detailsCaptured: true } });
  await expect(dialog.locator(".tool-status")).toHaveText("Completed");
  expect(reads).toBe(1);
  await dialog.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(dialog.locator('[data-tool-field="output"]')).toContainText("Later payload");
  expect(reads).toBe(2);
});
