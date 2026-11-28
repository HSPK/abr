import { test, expect } from "@playwright/test";
import { createInteractions } from "../../extensions/copilot/interactions.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, expandBoardProjects } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
}
const card = (page, id = PAYMENTS) => page.locator(`.board-panel[data-session-id="${id}"]`);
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
  await expect(form(page)).toContainText(pending.message);
  await expect(form(page, DOCS)).toContainText(question.message);
  await form(page).getByRole("textbox", { name: "Reason", exact: true }).fill("Payments only");
  await expect(form(page).getByRole("radio", { name: "Yes", exact: true })).toBeChecked();
  await page.screenshot({ path: info.outputPath("panel-ask-user.png"), animations: "disabled" });
  await form(page).getByRole("button", { name: "Send response", exact: true }).click();
  await expect(form(page)).toHaveCount(0);
  await expect(form(page, DOCS)).toContainText(question.message);
  await expect(page.locator("#boards-tab")).toHaveAttribute("aria-selected", "true");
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
  await form(page).getByRole("radio", { name: "Keep existing", exact: true }).check();
  await form(page).getByRole("button", { name: "Send response", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  await expect(form(page).getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  const [command] = (await control(request, "commands")).commands;
  await control(request, "command-result", { commandId: command.id, status: "delivery_unknown", error: "Uncertain response delivery" });
  await expect(form(page)).toContainText("Confirming response delivery");
  await card(page).getByRole("button", { name: "Collapse card", exact: true }).click();
  await card(page).getByRole("button", { name: "Restore card", exact: true }).click();
  await expect(form(page)).toContainText("Confirming response delivery");
  await expect(form(page).getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "New board tab", exact: true }).click();
  await page.getByRole("dialog", { name: "New board tab", exact: true }).getByRole("button", { name: "Create tab", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Custom", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(form(page)).toContainText("Confirming response delivery");
  await expect(form(page).getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  await card(page).locator(".board-open").click();
  const main = page.locator("#interaction-slot");
  await expect(main).toContainText("Confirming response delivery");
  await expect(main.getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  await page.locator("#boards-tab").click();
  await expect(form(page).getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("panel request reads fail visibly, pause offline and revalidate changed generations and fingerprints", async ({ page, request }) => {
  await control(request, "interactions", { requests: [question] });
  let fail = true;
  await page.route(`**/api/sessions/${encodeURIComponent(PAYMENTS)}/interactions?**`, route =>
    fail ? route.fulfill({ status: 503, json: { error: "Pending request read unavailable" } }) : route.continue());
  await login(page);
  await expect(form(page)).toContainText("Responses are paused");
  fail = false;
  await form(page).getByRole("button", { name: "Retry pending requests", exact: true }).click();
  await form(page).getByRole("radio", { name: "Keep existing", exact: true }).check();
  await control(request, "session", { id: PAYMENTS, patch: { connected: false } });
  await expect(form(page).getByRole("button", { name: "Send response", exact: true })).toBeDisabled();
  await control(request, "interactions", { requests: [{ ...question, fingerprint: "b".repeat(64), choices: ["New request"] }] });
  await control(request, "session", { id: PAYMENTS, patch: { connected: true, generation: "generation-2" } });
  await expect(form(page).getByRole("radio", { name: "Keep existing", exact: true })).toHaveCount(0);
  await form(page).getByRole("radio", { name: "New request", exact: true }).check();
  await form(page).getByRole("button", { name: "Send response", exact: true }).click();
  await expect(form(page)).toHaveCount(0);
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ sessionId: PAYMENTS, generation: "generation-2", requestFingerprint: "b".repeat(64) });
});
