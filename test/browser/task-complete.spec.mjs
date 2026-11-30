import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { NativeEventMapper } from "../../dist/history/native-events.js";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}

for (const width of [1440, 390]) test(`task_complete renders as a sanitized assistant reply, not a capsule at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset");
  const mapper = new NativeEventMapper(PAYMENTS, "generation-1");
  const summary = "## Task finished\n\nThe requested change is **ready**.\n\n- Original history preserved\n- No extra tool capsule\n\n" +
    "<script>window.__taskInjected=true</script><img src=\"https://example.com/task-image.png\" onerror=\"window.__taskInjected=true\">";
  for (const [type, data] of [
    ["tool.execution_start", { toolCallId: "task-complete", toolName: "task_complete", arguments: { summary } }],
    ["session.task_complete", { summary, success: true }],
    ["tool.execution_complete", { toolCallId: "task-complete", success: true, result: { content: "Task marked as complete." } }],
  ]) {
    const mapped = mapper.map({ id: randomUUID(), timestamp: new Date().toISOString(), type, data });
    if (mapped) await control(request, "events", { type: mapped.type, data: mapped.data });
  }
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  let detailReads = 0, remoteImages = 0;
  page.on("request", item => {
    if (item.url().includes("/tool-calls/")) detailReads++;
    if (item.url().includes("task-image.png")) remoteImages++;
  });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const reply = page.locator(".event.assistant").filter({ hasText: "Task finished" });
  await expect(reply).toHaveCount(1);
  await expect(reply.getByRole("heading", { name: "Task finished" })).toBeVisible();
  await expect(reply.locator("strong")).toHaveText("ready");
  await expect(reply.locator("li")).toHaveCount(2);
  await expect(page.locator(".tool-badge").filter({ hasText: "task_complete" })).toHaveCount(0);
  await expect(page.locator("#events")).not.toContainText("Task marked as complete.");
  expect(await page.evaluate(() => window.__taskInjected)).toBeUndefined();
  expect(detailReads).toBe(0);
  expect(remoteImages).toBe(0);
  await page.screenshot({ path: info.outputPath("task-complete-reply.png"), animations: "disabled" });
  await page.reload();
  await expect(reply).toHaveCount(1);
  await expect(page.locator(".tool-badge").filter({ hasText: "task_complete" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
