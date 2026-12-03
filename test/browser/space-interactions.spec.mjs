import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { createInteractions } from "../../extensions/copilot/interactions.mjs";
import { PAYMENTS, DOCS } from "./fixtures.mjs";
import { control, login, openSessionSpace, pin as card, spacePost } from "./spaces.mjs";

const form = (page, id = PAYMENTS) => card(page, id).getByTestId("interaction-panel");
const question = { requestId: "shared-question", kind: "question", fingerprint: "a".repeat(64),
  title: "Choose an approach", message: "Only answer this panel", choices: ["Keep existing", "Replace"],
  allowFreeform: true, canRespond: true };
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 320]) test(`panels reuse native ask_user forms and answer only the bound session at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const adapter = createInteractions({ session: { rpc: { ui: { handlePendingElicitation: async () => ({ success: true }) } } } });
  let pending;
  try {
    adapter.observe({ type: "elicitation.requested", data: {
      requestId: "ask-user-panel", message: "Choose settings for this session",
      requestedSchema: { properties: {
        enabled: { type: "boolean", title: "Enable change", default: true },
        note: { type: "string", title: "Reason", default: "Keep it scoped" },
      } },
    } });
    [pending] = (await adapter.snapshot()).requests;
  } finally { adapter.close(); }
  await control(request, "interactions", { id: PAYMENTS, requests: [pending] });
  await control(request, "interactions", { id: DOCS, requests: [{ ...question, requestId: pending.requestId }] });
  await login(page);
  await openSessionSpace(page);
  await expect(form(page)).toContainText(pending.message);
  await expect(form(page, DOCS)).toContainText(question.message);
  const prompt = form(page).locator(".interaction-message");
  await expect(prompt).toHaveCSS("font-size", "11px");
  expect(await prompt.evaluate(el => el.closest(".interaction-body").clientHeight / parseFloat(getComputedStyle(el).lineHeight))).toBeGreaterThanOrEqual(2);
  await form(page).getByRole("button", { name: "Expand pending input" }).click();
  await expect(prompt).toHaveCSS("font-size", "12px");
  await form(page).getByRole("button", { name: "Restore conversation history" }).click();
  await form(page).getByRole("textbox", { name: "Reason", exact: true }).fill("Payments only");
  await expect(form(page).getByRole("radio", { name: "Yes", exact: true })).toBeChecked();
  await page.screenshot({ path: info.outputPath("panel-ask-user.png"), animations: "disabled" });
  await form(page).getByRole("button", { name: "Send response", exact: true }).click();
  await expect(form(page)).toHaveCount(0);
  await expect(form(page, DOCS)).toContainText(question.message);
  await expect(page.locator("#spaces-tab")).toHaveAttribute("aria-selected", "true");
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ kind: "respond", sessionId: PAYMENTS, generation: "generation-1",
    requestId: pending.requestId, requestFingerprint: pending.fingerprint,
    response: { action: "submit", values: { enabled: true, note: "Payments only" } } });
  const ids = await page.locator("[id]").evaluateAll(elements => elements.map(element => element.id));
  expect(new Set(ids).size).toBe(ids.length);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("pending and uncertain response receipts remain locked across panel and main-chat transitions", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await control(request, "interactions", { requests: [question] });
  await login(page);
  await openSessionSpace(page, [PAYMENTS]);
  await form(page).getByRole("radio", { name: "Keep existing", exact: true }).check();
  await form(page).getByRole("button", { name: "Send response", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  await expect(form(page).getByRole("button", { name: "Submitting…", exact: true })).toBeDisabled();
  await expect(form(page).getByRole("status")).toHaveCount(0);
  const [command] = (await control(request, "commands")).commands;
  await control(request, "command-result", { commandId: command.id, status: "delivery_unknown", error: "Uncertain response delivery" });
  await expect(form(page)).toContainText("Confirming response delivery");
  await card(page).getByRole("button", { name: "Collapse conversation", exact: true }).click();
  await card(page).getByRole("button", { name: "Expand conversation", exact: true }).click();
  await expect(form(page)).toContainText("Confirming response delivery");
  await expect(form(page).getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  await card(page).getByRole("button", { name: "Open session", exact: true }).click();
  const main = page.locator("#interaction-slot");
  await expect(main).toContainText("Confirming response delivery");
  await expect(main.getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  await page.locator("#spaces-tab").click();
  await expect(form(page).getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("pending requests retry visibly and cannot follow a stale pin into a replacement generation", async ({ page, request }) => {
  await control(request, "interactions", { requests: [question] });
  let fail = true;
  await page.route(`**/api/sessions/${encodeURIComponent(PAYMENTS)}/interactions?**`, route =>
    fail ? route.fulfill({ status: 503, json: { error: "Pending request read unavailable" } }) : route.continue());
  await login(page);
  await openSessionSpace(page, [PAYMENTS]);
  await expect(form(page)).toContainText("Responses are paused");
  fail = false;
  await form(page).getByRole("button", { name: "Retry pending requests", exact: true }).click();
  await form(page).getByRole("radio", { name: "Keep existing", exact: true }).check();
  await control(request, "session", { id: PAYMENTS, patch: { connected: false } });
  await expect(form(page).getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  await control(request, "interactions", { requests: [{ ...question, fingerprint: "b".repeat(64), choices: ["New request"] }] });
  await control(request, "session", { id: PAYMENTS, patch: { connected: true, generation: "generation-2" } });
  await expect(card(page)).toContainText("Bound generation unavailable");
  await expect(form(page)).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: "Open session", exact: true })).toBeDisabled();
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#sessions-tab").click();
  await openSessionSpace(page, [PAYMENTS]);
  await form(page).getByRole("radio", { name: "New request", exact: true }).check();
  await form(page).getByRole("button", { name: "Send response", exact: true }).click();
  await expect(form(page)).toHaveCount(0);
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ sessionId: PAYMENTS, generation: "generation-2", requestFingerprint: "b".repeat(64) });
});

test.describe("mobile work card", () => {
  test.use({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
  test("a card records a reviewed decision in place without sending commands", async ({ page, request }) => {
    await login(page);
    const space = await spacePost(page, "", { title: "Rollout plan" }), path = `/${space.id}/operations`;
    const item = { id: randomUUID(), x: 0, y: 0, width: 280, height: 224, kind: "work", status: "decision",
      title: "Rollout", body: "Which day?", decisionOptions: ["Monday", "Tuesday"] };
    const doc = await spacePost(page, path, { requestId: randomUUID(), baseRevision: space.revision,
      operations: [{ type: "add", node: item }] });
    await page.locator("#spaces-tab").click();
    const work = page.getByRole("article", { name: "Work item: Rollout" });
    await work.getByRole("button", { name: "Answer decision" }).tap();
    const dialog = work.getByRole("region", { name: "Answer decision" });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await dialog.getByRole("radio", { name: "Monday" }).check();
    const revised = await spacePost(page, path, { requestId: randomUUID(), baseRevision: doc.revision,
      operations: [{ type: "update", id: item.id, patch: { body: "Which day for the limited rollout?" } }] });
    const record = dialog.getByRole("button", { name: "Record decision" });
    await expect(dialog.getByRole("alert")).toContainText("The Space changed");
    await expect(record).toBeDisabled();
    await dialog.getByRole("button", { name: "Review current decision" }).tap();
    await expect(dialog).toContainText("Which day for the limited rollout?");
    await expect(record).toBeDisabled();
    await dialog.getByRole("radio", { name: "Tuesday" }).check();
    const saved = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "POST");
    await record.tap();
    const response = await saved;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toMatchObject({ baseRevision: revised.revision,
      operations: [{ type: "update", id: item.id, patch: { status: "doing", decisionAnswer: "Tuesday" } }] });
    expect((await response.json()).nodes[0]).toMatchObject({ id: item.id, status: "doing", decisionAnswer: "Tuesday" });
    await expect(dialog).toHaveCount(0);
    await expect(work).toContainText("Decision: Tuesday");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
});
